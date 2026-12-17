use std::collections::{HashMap, VecDeque};
use std::fs;
use std::io::{self, BufRead, BufWriter, Cursor, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
#[cfg(test)]
use std::sync::atomic::AtomicU64;
use std::sync::mpsc::{self, SyncSender};
use std::sync::{Arc, Condvar, Mutex};
use std::thread;
use std::time::UNIX_EPOCH;

use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use base64::Engine as _;
use image::codecs::jpeg::JpegEncoder;
use image::codecs::png::{CompressionType as PngCompressionType, FilterType as PngFilterType, PngEncoder};
use image::imageops::FilterType;
use image::{
    DynamicImage, ExtendedColorType, GenericImageView, ImageEncoder as _, ImageReader, Limits, Rgb,
    RgbImage,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use undoc::pptx::PptxParser;
use undoc::raster::{RasteredSlide, SlideRasterOptions};

mod legacy_ppt;
mod slide_pictures;

// Keep the format choice with the cached parser, including for byte-only RPCs.
enum DeckParser {
    Pptx(PptxParser, slide_pictures::Cache),
    Ppt(legacy_ppt::Deck),
}

impl DeckParser {
    fn from_bytes(bytes: Vec<u8>) -> Result<Self, String> {
        if bytes.starts_with(&[0xD0, 0xCF, 0x11, 0xE0, 0xA1, 0xB1, 0x1A, 0xE1]) {
            legacy_ppt::Deck::open(bytes).map(Self::Ppt)
        } else if bytes.starts_with(b"PK") {
            let parser = PptxParser::from_bytes(bytes)
                .map_err(|e| format!("Failed to open PPTX deck: {e}"))?;
            let pictures = slide_pictures::Cache::default();
            Ok(Self::Pptx(parser, pictures))
        } else {
            Err("Unrecognized PowerPoint file format".into())
        }
    }

    fn slide_count(&self) -> usize {
        match self {
            Self::Pptx(parser, _) => parser.slide_count(),
            Self::Ppt(deck) => deck.document.sections.len(),
        }
    }

    fn size(&self) -> (u64, u64) {
        match self {
            Self::Pptx(parser, _) => parse_slide_size_emu(parser),
            Self::Ppt(deck) => deck.size_emu(),
        }
    }

    fn render_slide(&self, index: usize, options: &SlideRasterOptions) -> Result<RasteredSlide, String> {
        match self {
            Self::Pptx(parser, _) => parser.render_slide(index, options).map_err(|e| e.to_string()),
            Self::Ppt(deck) => deck.render_slide(index, options),
        }
    }
}

const EMU_PER_PT: f64 = 12_700.0;
const DEFAULT_SLIDE_CX: u64 = 9_144_000;
const DEFAULT_SLIDE_CY: u64 = 6_858_000;
const MAX_THUMBNAIL_HEIGHT: f64 = 4096.0;
const MAX_IMAGE_PIXELS: u64 = 64_000_000;
const MAX_PARALLEL_PPTX: usize = 4;
const DECK_CACHE_MAX_ENTRIES: usize = 4;
const DECK_CACHE_MAX_BYTES: usize = 128 * 1024 * 1024;
const DECK_CACHE_SINGLE_MAX_BYTES: usize = 256 * 1024 * 1024;
const MAX_QUEUED_JOBS: usize = 128;
const WRITER_CHANNEL_BOUND: usize = 64;

#[derive(Deserialize)]
struct RpcRequest {
    #[allow(dead_code)]
    jsonrpc: Option<String>,
    id: Option<Value>,
    method: String,
    params: Option<Value>,
}

#[derive(Serialize)]
struct RpcError {
    code: i32,
    message: String,
}

#[derive(Serialize)]
struct RpcResponse {
    jsonrpc: &'static str,
    id: Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    result: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<RpcError>,
}

#[derive(Clone, PartialEq, Eq, Hash)]
struct DeckKey {
    path: PathBuf,
    #[cfg(unix)]
    unix_identity: (u64, u64, i64, i64),
    #[cfg(windows)]
    creation_time: u64,
    mtime_ns: i128,
    size: u64,
}

#[derive(Clone)]
struct DeckEntry {
    key: DeckKey,
    parser: Arc<Mutex<DeckParser>>,
    slide_count: usize,
    cx: u64,
    cy: u64,
}

struct DeckCache {
    entries: VecDeque<DeckEntry>,
    total_bytes: usize,
}

impl DeckCache {
    fn new() -> Self {
        Self {
            entries: VecDeque::with_capacity(DECK_CACHE_MAX_ENTRIES),
            total_bytes: 0,
        }
    }

    fn get(&mut self, key: &DeckKey) -> Option<DeckEntry> {
        let pos = self.entries.iter().position(|e| &e.key == key)?;
        if self.entries[pos].parser.is_poisoned() {
            let removed = self.entries.remove(pos)?;
            self.total_bytes = self.total_bytes.saturating_sub(removed.key.size as usize);
            return None;
        }
        if pos != 0 {
            if let Some(entry) = self.entries.remove(pos) {
                self.entries.push_front(entry);
            }
        }
        self.entries.front().cloned()
    }

    fn insert(
        &mut self,
        key: DeckKey,
        parser: DeckParser,
        slide_count: usize,
        cx: u64,
        cy: u64,
    ) -> DeckEntry {
        if let Some(existing) = self.get(&key) {
            return existing;
        }
        // Replace stale versions of the same path before inserting.
        let mut idx = 0;
        while idx < self.entries.len() {
            if self.entries[idx].key.path == key.path {
                if let Some(removed) = self.entries.remove(idx) {
                    self.total_bytes = self.total_bytes.saturating_sub(removed.key.size as usize);
                }
            } else {
                idx += 1;
            }
        }

        let size = key.size as usize;
        let entry = DeckEntry {
            key,
            parser: Arc::new(Mutex::new(parser)),
            slide_count,
            cx,
            cy,
        };

        if size <= DECK_CACHE_SINGLE_MAX_BYTES {
            while self.entries.len() >= DECK_CACHE_MAX_ENTRIES
                || (!self.entries.is_empty() && self.total_bytes + size > DECK_CACHE_MAX_BYTES)
            {
                if let Some(evicted) = self.entries.pop_back() {
                    self.total_bytes = self.total_bytes.saturating_sub(evicted.key.size as usize);
                }
            }
            self.total_bytes += size;
            self.entries.push_front(entry.clone());
        }
        entry
    }
}

type InflightLoadCell = Arc<(Mutex<Option<Result<DeckEntry, String>>>, Condvar)>;

struct SharedState {
    font_dirs: Vec<PathBuf>,
    decks: Mutex<DeckCache>,
    inflight_loads: Mutex<HashMap<DeckKey, InflightLoadCell>>,
    cancelled: Mutex<HashMap<String, Arc<AtomicBool>>>,
    #[cfg(test)]
    deck_opens: AtomicU64,
}

struct Job {
    id: Value,
    method: String,
    param: Value,
    cancel_key: String,
    cancel_flag: Arc<AtomicBool>,
}

impl Job {
    fn deck_path(&self) -> Option<&Path> {
        if self.method != "slide.render" {
            return None;
        }
        self.param.get("path")?.as_str().map(Path::new)
    }
}

struct QueueState {
    active_decks: HashMap<PathBuf, usize>,
    high: VecDeque<Job>,
    normal: VecDeque<Job>,
    closed: bool,
}

struct BoundedQueue {
    state: Mutex<QueueState>,
    not_empty: Condvar,
}

impl BoundedQueue {
    fn new() -> Self {
        Self {
            state: Mutex::new(QueueState {
                active_decks: HashMap::new(),
                high: VecDeque::with_capacity(MAX_QUEUED_JOBS / 4),
                normal: VecDeque::with_capacity(MAX_QUEUED_JOBS),
                closed: false,
            }),
            not_empty: Condvar::new(),
        }
    }

    fn try_push(&self, job: Job, is_high: bool) -> Result<(), Job> {
        let mut guard = self.state.lock().unwrap();
        if guard.closed || (guard.high.len() + guard.normal.len()) >= MAX_QUEUED_JOBS {
            return Err(job);
        }
        if is_high {
            guard.high.push_back(job);
        } else {
            guard.normal.push_back(job);
        }
        self.not_empty.notify_one();
        Ok(())
    }

    fn cancel_queued(&self, cancel_key: &str) -> Option<Job> {
        let mut guard = self.state.lock().unwrap();
        if let Some(pos) = guard.high.iter().position(|j| j.cancel_key == cancel_key) {
            return guard.high.remove(pos);
        }
        let pos = guard.normal.iter().position(|j| j.cancel_key == cancel_key)?;
        guard.normal.remove(pos)
    }

    fn pop(&self) -> Option<Job> {
        let mut guard = self.state.lock().unwrap();
        loop {
            let state = &mut *guard;
            let ready = |job: &Job| {
                job.deck_path().is_none_or(|path| {
                    let pptx = path.extension().is_some_and(|ext| ext.eq_ignore_ascii_case("pptx"));
                    let limit = if pptx { MAX_PARALLEL_PPTX } else { 1 };
                    state.active_decks.get(path).copied().unwrap_or(0) < limit
                })
            };
            let take_ready = |jobs: &mut VecDeque<Job>| {
                let pos = jobs.iter().position(ready)?;
                jobs.remove(pos)
            };
            if let Some(job) = take_ready(&mut state.high).or_else(|| take_ready(&mut state.normal)) {
                if let Some(path) = job.deck_path() {
                    *state.active_decks.entry(path.to_owned()).or_default() += 1;
                }
                return Some(job);
            }
            if guard.closed {
                return None;
            }
            guard = self.not_empty.wait(guard).unwrap();
        }
    }

    fn finish(&self, job: &Job) {
        if let Some(path) = job.deck_path() {
            let mut state = self.state.lock().unwrap();
            if let Some(count) = state.active_decks.get_mut(path) {
                *count -= 1;
                if *count == 0 {
                    state.active_decks.remove(path);
                }
            }
            self.not_empty.notify_all();
        }
    }

    fn close(&self) {
        let mut guard = self.state.lock().unwrap();
        guard.closed = true;
        self.not_empty.notify_all();
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RenderSlideParams {
    path: Option<String>,
    bytes_base64: Option<String>,
    slide_index: usize,
    width: Option<u32>,
    max_width: Option<u32>,
    max_height: Option<u32>,
    format: Option<String>,
    quality: Option<u8>,
    max_bytes: Option<usize>,
    background: Option<String>,
}

impl RenderSlideParams {
    // ems-thumbnail requests a fixed pixel width. The phone supplies a
    // bounding box and byte budget, which always take precedence.
    fn fixed_width(&self) -> bool {
        self.width.is_some()
            && self.max_width.is_none()
            && self.max_height.is_none()
            && self.max_bytes.is_none()
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct EncodeImageParams {
    path: Option<String>,
    bytes_base64: Option<String>,
    format: Option<String>,
    max_width: Option<u32>,
    max_height: Option<u32>,
    quality: Option<u8>,
    max_bytes: Option<usize>,
    background: Option<String>,
}

#[derive(Deserialize)]
struct CancelParams {
    id: Value,
}

fn id_key(id: &Value) -> String {
    match id {
        Value::String(s) => format!("s:{s}"),
        Value::Number(n) => format!("n:{n}"),
        other => format!("j:{other}"),
    }
}

fn first_param(params: Option<Value>) -> Value {
    match params {
        Some(Value::Array(mut arr)) if !arr.is_empty() => arr.remove(0),
        Some(obj @ Value::Object(_)) => obj,
        _ => Value::Object(serde_json::Map::new()),
    }
}

fn read_input_bytes(path: Option<&str>, bytes_base64: Option<&str>) -> Result<Vec<u8>, String> {
    if let Some(p) = path {
        if p.is_empty() {
            return Err("Path must not be empty".to_string());
        }
        return fs::read(p).map_err(|e| format!("Failed to read {p}: {e}"));
    }
    if let Some(b64) = bytes_base64 {
        return BASE64_STANDARD
            .decode(b64)
            .map_err(|e| format!("Invalid base64 payload: {e}"));
    }
    Err("Presentation or image source is required".to_string())
}

fn stat_deck_key(path: &Path, file: &fs::File) -> Result<DeckKey, String> {
    #[cfg(unix)]
    use std::os::unix::fs::MetadataExt;
    #[cfg(windows)]
    use std::os::windows::fs::MetadataExt;
    let meta = file.metadata()
        .map_err(|e| format!("Failed to stat {}: {e}", path.display()))?;
    if !meta.is_file() {
        return Err(format!("Presentation path is not a file: {}", path.display()));
    }
    let mtime_ns = match meta.modified() {
        Ok(ts) => match ts.duration_since(UNIX_EPOCH) {
            Ok(d) => d.as_nanos() as i128,
            Err(e) => -(e.duration().as_nanos() as i128),
        },
        Err(_) => 0,
    };
    Ok(DeckKey {
        path: path.to_path_buf(),
        #[cfg(unix)]
        unix_identity: (meta.dev(), meta.ino(), meta.ctime(), meta.ctime_nsec()),
        #[cfg(windows)]
        creation_time: meta.creation_time(),
        mtime_ns,
        size: meta.len(),
    })
}

fn read_deck_version(file: &mut fs::File, key: &DeckKey) -> Result<Vec<u8>, String> {
    let mut bytes = Vec::new();
    file.read_to_end(&mut bytes).map_err(|e| format!("Failed to read {}: {e}", key.path.display()))?;
    if bytes.len() as u64 != key.size || stat_deck_key(&key.path, file)? != *key {
        return Err("Presentation changed while loading".into());
    }
    Ok(bytes)
}

struct InflightLoadGuard<'a> {
    state: &'a SharedState,
    key: DeckKey,
    cell: InflightLoadCell,
    finished: bool,
}

impl<'a> InflightLoadGuard<'a> {
    fn finish(&mut self, outcome: Result<DeckEntry, String>) {
        self.finished = true;
        self.state.inflight_loads.lock().unwrap().remove(&self.key);
        let (lock, cvar) = &*self.cell;
        *lock.lock().unwrap() = Some(outcome);
        cvar.notify_all();
    }
}

impl Drop for InflightLoadGuard<'_> {
    fn drop(&mut self) {
        if self.finished {
            return;
        }
        self.state.inflight_loads.lock().unwrap().remove(&self.key);
        let (lock, cvar) = &*self.cell;
        let mut guard = lock.lock().unwrap();
        if guard.is_none() {
            *guard = Some(Err("Presentation load aborted".to_string()));
        }
        cvar.notify_all();
    }
}

fn load_cached_deck(
    state: &SharedState,
    path_str: &str,
) -> Result<DeckEntry, String> {
    if path_str.is_empty() {
        return Err("Path must not be empty".to_string());
    }
    let path = Path::new(path_str);
    let mut file = fs::File::open(path).map_err(|e| format!("Failed to read {path_str}: {e}"))?;
    let key = stat_deck_key(path, &file)?;
    if let Some(hit) = state.decks.lock().unwrap().get(&key) {
        return Ok(hit);
    }

    let (cell, is_leader) = {
        let mut inflight = state.inflight_loads.lock().unwrap();
        if let Some(existing) = inflight.get(&key) {
            (Arc::clone(existing), false)
        } else {
            let cell = Arc::new((Mutex::new(None), Condvar::new()));
            inflight.insert(key.clone(), Arc::clone(&cell));
            (cell, true)
        }
    };

    if !is_leader {
        let (lock, cvar) = &*cell;
        let mut guard = lock.lock().unwrap();
        while guard.is_none() {
            guard = cvar.wait(guard).unwrap();
        }
        return guard.as_ref().unwrap().clone();
    }

    let mut load_guard = InflightLoadGuard {
        state,
        key: key.clone(),
        cell,
        finished: false,
    };

    // The first lookup may have raced a load that has since finished.
    let loaded = (|| {
        if let Some(entry) = state.decks.lock().unwrap().get(&key) {
            return Ok(entry);
        }
        let bytes = read_deck_version(&mut file, &key)?;
        let parser = DeckParser::from_bytes(bytes)?;
        #[cfg(test)]
        state.deck_opens.fetch_add(1, Ordering::Relaxed);
        let slide_count = parser.slide_count();
        let (cx, cy) = parser.size();
        Ok(state.decks.lock().unwrap().insert(key, parser, slide_count, cx, cy))
    })();
    load_guard.finish(loaded.clone());
    loaded
}

fn parse_slide_size_emu(parser: &PptxParser) -> (u64, u64) {
    let Ok(xml) = parser.container().read_xml("ppt/presentation.xml") else {
        return (DEFAULT_SLIDE_CX, DEFAULT_SLIDE_CY);
    };
    extract_sld_sz(&xml).unwrap_or((DEFAULT_SLIDE_CX, DEFAULT_SLIDE_CY))
}

fn extract_sld_sz(xml: &str) -> Option<(u64, u64)> {
    let mut search = xml;
    while let Some(lt) = search.find('<') {
        let rest = &search[lt + 1..];
        let end = rest.find('>')?;
        let tag = &rest[..end];
        let name = tag.split(|c: char| c.is_whitespace() || c == '/').next()?;
        let local = name.rsplit(':').next().unwrap_or(name);
        if local == "sldSz" {
            let cx = extract_xml_u64_attr(tag, "cx")?;
            let cy = extract_xml_u64_attr(tag, "cy")?;
            if cx > 0 && cy > 0 {
                return Some((cx, cy));
            }
        }
        search = &rest[end + 1..];
    }
    None
}

fn extract_xml_u64_attr(tag: &str, attr: &str) -> Option<u64> {
    let bytes = tag.as_bytes();
    let mut i = 0;
    while i < bytes.len() && !bytes[i].is_ascii_whitespace() && bytes[i] != b'/' {
        i += 1;
    }
    while i < bytes.len() {
        while i < bytes.len() && (bytes[i].is_ascii_whitespace() || bytes[i] == b'/') {
            i += 1;
        }
        let start = i;
        while i < bytes.len()
            && !bytes[i].is_ascii_whitespace()
            && bytes[i] != b'='
            && bytes[i] != b'/'
        {
            i += 1;
        }
        if i == start {
            break;
        }
        let key = &tag[start..i];
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i < bytes.len() && bytes[i] == b'=' {
            i += 1;
            while i < bytes.len() && bytes[i].is_ascii_whitespace() {
                i += 1;
            }
            if i < bytes.len() && (bytes[i] == b'"' || bytes[i] == b'\'') {
                let quote = bytes[i];
                i += 1;
                let vstart = i;
                while i < bytes.len() && bytes[i] != quote {
                    i += 1;
                }
                let val = &tag[vstart..i];
                if i < bytes.len() {
                    i += 1;
                }
                if key == attr {
                    return val.trim().parse::<u64>().ok();
                }
            }
        }
    }
    None
}

fn slide_points(cx: u64, cy: u64) -> (u32, u32) {
    let w = ((cx as f64) / EMU_PER_PT).round().max(1.0) as u32;
    let h = ((cy as f64) / EMU_PER_PT).round().max(1.0) as u32;
    (w, h)
}

fn parse_background(bg: Option<&str>) -> [u8; 3] {
    match bg.unwrap_or("white") {
        "black" => [0, 0, 0],
        _ => [255, 255, 255],
    }
}

fn composite_straight_rgba(rgba: &[u8], width: u32, height: u32, bg: [u8; 3]) -> RgbImage {
    let mut rgb = RgbImage::new(width, height);
    for (dst, src) in rgb.pixels_mut().zip(rgba.chunks_exact(4)) {
        let a = src[3] as u16;
        if a == 255 {
            *dst = Rgb([src[0], src[1], src[2]]);
        } else if a == 0 {
            *dst = Rgb(bg);
        } else {
            let inv = 255 - a;
            let r = ((src[0] as u16 * a + bg[0] as u16 * inv + 127) / 255) as u8;
            let g = ((src[1] as u16 * a + bg[1] as u16 * inv + 127) / 255) as u8;
            let b = ((src[2] as u16 * a + bg[2] as u16 * inv + 127) / 255) as u8;
            *dst = Rgb([r, g, b]);
        }
    }
    rgb
}

fn composite_premultiplied_rgba(rgba: &[u8], width: u32, height: u32, bg: [u8; 3]) -> RgbImage {
    let mut rgb = RgbImage::new(width, height);
    for (dst, src) in rgb.pixels_mut().zip(rgba.chunks_exact(4)) {
        let a = src[3] as u16;
        if a == 255 {
            *dst = Rgb([src[0], src[1], src[2]]);
        } else if a == 0 {
            *dst = Rgb(bg);
        } else {
            let inv = 255 - a;
            let r = src[0].saturating_add(((bg[0] as u16 * inv + 127) / 255) as u8);
            let g = src[1].saturating_add(((bg[1] as u16 * inv + 127) / 255) as u8);
            let b = src[2].saturating_add(((bg[2] as u16 * inv + 127) / 255) as u8);
            *dst = Rgb([r, g, b]);
        }
    }
    rgb
}

fn encode_fast_png(rgba: &[u8], width: u32, height: u32) -> Result<Vec<u8>, String> {
    let mut out = Vec::with_capacity((width as usize * height as usize) / 2);
    let encoder = PngEncoder::new_with_quality(
        &mut out,
        PngCompressionType::Fast,
        PngFilterType::Sub,
    );
    encoder
        .write_image(rgba, width, height, ExtendedColorType::Rgba8)
        .map_err(|e| format!("PNG encoding failed: {e}"))?;
    Ok(out)
}

fn encode_lossless_webp(
    pixels: &[u8],
    width: u32,
    height: u32,
    color: ExtendedColorType,
) -> Result<Vec<u8>, String> {
    let mut bytes = Vec::new();
    image::codecs::webp::WebPEncoder::new_lossless(&mut bytes)
        .encode(pixels, width, height, color)
        .map_err(|e| format!("Lossless WebP encoding failed: {e}"))?;
    Ok(bytes)
}

// Keep sharp slide edges lossless when possible. Try lossy WebP at full
// size before shrinking a busy picture.
fn remote_webp(
    mut rgb: RgbImage,
    slide: bool,
    max_bytes: Option<usize>,
) -> Result<(Value, Vec<u8>), String> {
    const LIMIT: usize = 24 * 1024;
    let limit = max_bytes.unwrap_or(LIMIT).min(LIMIT);
    let mut config = webp_lossy::Config::new(75.0);
    config.method = 0;
    let encoder = webp_lossy::Encoder::new(config);
    let mut lossless = slide;
    loop {
        let (w, h) = rgb.dimensions();
        if w == 0 || h == 0 || w > 384 || h > 216 {
            return Err("Invalid remote thumbnail dimensions".into());
        }
        let mut bytes = Vec::new();
        if lossless {
            bytes = encode_lossless_webp(rgb.as_raw(), w, h, ExtendedColorType::Rgb8)?;
        }
        if !lossless || bytes.len() > limit {
            lossless = false;
            bytes = encoder
                .encode_rgb(w, h, rgb.as_raw())
                .map_err(|e| format!("WebP encoding failed: {e}"))?;
        }
        if bytes.len() <= limit {
            return Ok((json!({ "mime": "image/webp", "width": w, "height": h }), bytes));
        }
        if w == 1 && h == 1 {
            return Err("Thumbnail exceeds size limit".into());
        }
        rgb = image::imageops::resize(&rgb, (w / 2).max(1), (h / 2).max(1), FilterType::Triangle);
    }
}

// A deck that cannot be rasterized may still include an Office cover. Read
// just that image, with a bound on decompressed bytes, and never extract it.
fn embedded_cover(path: &str) -> Option<Vec<u8>> {
    const LIMIT: u64 = 2 << 20;
    let mut zip = zip::ZipArchive::new(fs::File::open(path).ok()?).ok()?;
    let name = zip
        .file_names()
        .flatten()
        .find(|name| {
            matches!(
                name.to_ascii_lowercase().as_str(),
                "docprops/thumbnail.jpeg" | "docprops/thumbnail.jpg" | "docprops/thumbnail.png"
            )
        })?
        .into_owned();
    let entry = zip.by_name(&name).ok()?;
    if entry.size() > LIMIT {
        return None;
    }
    let mut bytes = Vec::new();
    entry.take(LIMIT + 1).read_to_end(&mut bytes).ok()?;
    (bytes.len() <= LIMIT as usize).then_some(bytes)
}

fn encode_jpeg_bounded(
    mut rgb: RgbImage,
    quality: u8,
    max_bytes: Option<usize>,
) -> Result<(Vec<u8>, u32, u32), String> {
    let q = quality.clamp(1, 100);
    loop {
        let (w, h) = rgb.dimensions();
        let mut out = Vec::new();
        let mut encoder = JpegEncoder::new_with_quality(&mut out, q);
        encoder
            .encode_image(&rgb)
            .map_err(|e| format!("JPEG encoding failed: {e}"))?;
        if max_bytes.is_none_or(|limit| out.len() <= limit) {
            return Ok((out, w, h));
        }
        if w == 1 && h == 1 {
            return Err("Thumbnail exceeds size limit".to_string());
        }
        let next_w = (w / 2).max(1);
        let next_h = (h / 2).max(1);
        rgb = image::imageops::resize(&rgb, next_w, next_h, FilterType::Triangle);
    }
}

fn handle_slide_render(
    state: &SharedState,
    param: Value,
    cancel_flag: &AtomicBool,
) -> Result<(Value, Vec<u8>), String> {
    if cancel_flag.load(Ordering::Relaxed) {
        return Err("Cancelled".to_string());
    }
    let req: RenderSlideParams =
        serde_json::from_value(param).map_err(|e| format!("Invalid slide.render params: {e}"))?;

    let result = render_slide(state, &req, cancel_flag);
    if result.is_err()
        && req.slide_index == 0
        && req.format.as_deref() == Some("webp")
        && !req.fixed_width()
        && !cancel_flag.load(Ordering::Relaxed)
    {
        if let Some(cover) = req.path.as_deref().and_then(embedded_cover) {
            let (w, h) = (req.max_width.unwrap_or(384), req.max_height.unwrap_or(216));
            let rgb = encode_raster_to_rgb(&cover, w, h, [255; 3])?;
            return remote_webp(rgb, true, req.max_bytes);
        }
    }
    result
}

fn render_slide(
    state: &SharedState,
    req: &RenderSlideParams,
    cancel_flag: &AtomicBool,
) -> Result<(Value, Vec<u8>), String> {
    let (parser, entry_cx, entry_cy, slide_count) = if let Some(path) = &req.path {
        let entry = load_cached_deck(state, path)?;
        (entry.parser, entry.cx, entry.cy, entry.slide_count)
    } else {
        let bytes = read_input_bytes(None, req.bytes_base64.as_deref())?;
        let parser = DeckParser::from_bytes(bytes)?;
        let (cx, cy) = parser.size();
        let count = parser.slide_count();
        (Arc::new(Mutex::new(parser)), cx, cy, count)
    };

    if req.slide_index >= slide_count {
        return Err(format!("Slide {} does not exist", req.slide_index));
    }

    let cx = entry_cx.max(12_700);
    let cy = entry_cy.max(12_700);
    let (slide_w_pt, slide_h_pt) = slide_points(cx, cy);
    let format = req.format.as_deref().unwrap_or("png");

    let desktop = format == "png" || (format == "webp" && req.fixed_width());
    let target_width: u32 = match format {
        _ if desktop => {
            let w = req.width.unwrap_or(240).clamp(16, 640);
            let h = ((w as f64) * (cy as f64) / (cx as f64)).round().max(1.0);
            if !h.is_finite() || h > MAX_THUMBNAIL_HEIGHT {
                return Err("Invalid thumbnail dimensions".to_string());
            }
            w
        }
        "jpeg" | "webp" => {
            let max_w = req.max_width.unwrap_or(384).max(1) as f64;
            let max_h = req.max_height.unwrap_or(216).max(1) as f64;
            let w_pt = (cx as f64) / EMU_PER_PT;
            let h_pt = (cy as f64) / EMU_PER_PT;
            let scale = (max_w / w_pt).min(max_h / h_pt).min(1.0);
            (w_pt * scale).round().max(1.0) as u32
        }
        other => return Err(format!("Unsupported thumbnail format: {other}")),
    };

    if cancel_flag.load(Ordering::Relaxed) {
        return Err("Cancelled".to_string());
    }

    let dpi = ((target_width as f64) * 72.0 * EMU_PER_PT / (cx as f64)) as f32;
    let render = |parser: &DeckParser| -> Result<RasteredSlide, String> {
        if cancel_flag.load(Ordering::Relaxed) {
            return Err("Cancelled".to_string());
        }
        let fast_opts = SlideRasterOptions {
            dpi,
            fonts: Vec::new(),
            font_dirs: if matches!(parser, DeckParser::Ppt(_)) { state.font_dirs.clone() } else { Vec::new() },
            system_fonts: true,
        };

        let mut slide = parser
            .render_slide(req.slide_index, &fast_opts)
            .map_err(|e| format!("Failed to render slide {}: {e}", req.slide_index))?;

        if slide.gaps.text_runs > 0
            && !state.font_dirs.is_empty()
            && !cancel_flag.load(Ordering::Relaxed)
        {
            let fallback_opts = SlideRasterOptions {
                dpi,
                fonts: Vec::new(),
                font_dirs: state.font_dirs.clone(),
                system_fonts: true,
            };
            if let Ok(retried) = parser.render_slide(req.slide_index, &fallback_opts) {
                slide = retried;
            }
        }

        Ok(slide)
    };

    let lock = || parser.lock().map_err(|_| "Deck parser unavailable".to_string());
    let package = {
        let mut parser = lock()?;
        if cancel_flag.load(Ordering::Relaxed) {
            return Err("Cancelled".to_string());
        }
        match &mut *parser {
            DeckParser::Pptx(deck, pictures) => pictures.extract(deck, req.slide_index),
            DeckParser::Ppt(_) => None,
        }
    };
    if cancel_flag.load(Ordering::Relaxed) {
        return Err("Cancelled".to_string());
    }
    // Each private slide parser has its own ZIP cursor. Decode, paint and
    // encode outside the deck lock, including any fallback font pass.
    let slide = match package.and_then(slide_pictures::Slide::into_parser) {
        Some(parser) => render(&DeckParser::Pptx(parser, slide_pictures::Cache::default()))
            .or_else(|_| render(&*lock()?))?,
        None => render(&*lock()?)?,
    };

    if cancel_flag.load(Ordering::Relaxed) {
        return Err("Cancelled".to_string());
    }

    match format {
        _ if desktop => {
            // Keep the original RGBA raster and report the deck dimensions
            // in points for the desktop's X-Slide-Width/Height headers.
            let (mime, bytes) = if format == "webp" {
                let bytes = encode_lossless_webp(
                    &slide.rgba,
                    slide.width,
                    slide.height,
                    ExtendedColorType::Rgba8,
                )?;
                ("image/webp", bytes)
            } else {
                let bytes = encode_fast_png(&slide.rgba, slide.width, slide.height)?;
                ("image/png", bytes)
            };
            Ok((
                json!({
                    "mime": mime,
                    "width": slide_w_pt,
                    "height": slide_h_pt,
                }),
                bytes,
            ))
        }
        "jpeg" | "webp" => {
            let bg = parse_background(req.background.as_deref());
            let mut rgb = composite_premultiplied_rgba(&slide.rgba, slide.width, slide.height, bg);
            let max_w = req.max_width.unwrap_or(384).max(1);
            let max_h = req.max_height.unwrap_or(216).max(1);
            if rgb.width() > max_w || rgb.height() > max_h {
                let scale = (max_w as f64 / rgb.width() as f64)
                    .min(max_h as f64 / rgb.height() as f64)
                    .min(1.0);
                let nw = ((rgb.width() as f64) * scale).round().max(1.0) as u32;
                let nh = ((rgb.height() as f64) * scale).round().max(1.0) as u32;
                rgb = image::imageops::resize(&rgb, nw, nh, FilterType::Triangle);
            }
            if format == "webp" {
                return remote_webp(rgb, true, req.max_bytes);
            }
            let quality = req.quality.unwrap_or(60);
            let (jpeg, w, h) = encode_jpeg_bounded(rgb, quality, req.max_bytes)?;
            Ok((
                json!({
                    "mime": "image/jpeg",
                    "width": w,
                    "height": h,
                }),
                jpeg,
            ))
        }
        _ => unreachable!(),
    }
}

fn looks_like_svg(path: Option<&str>, bytes: &[u8]) -> bool {
    if let Some(p) = path {
        if Path::new(p)
            .extension()
            .and_then(|e| e.to_str())
            .is_some_and(|e| e.eq_ignore_ascii_case("svg") || e.eq_ignore_ascii_case("svgz"))
        {
            return true;
        }
    }
    let head_len = bytes.len().min(512);
    let head = String::from_utf8_lossy(&bytes[..head_len]);
    let trimmed = head.trim_start_matches('\u{feff}').trim_start();
    trimmed.starts_with("<svg")
        || (trimmed.starts_with("<?xml") && trimmed.contains("<svg"))
}

fn encode_svg_to_rgb(
    bytes: &[u8],
    max_w: u32,
    max_h: u32,
    bg: [u8; 3],
) -> Result<RgbImage, String> {
    let opt = resvg::usvg::Options::default();
    let tree = resvg::usvg::Tree::from_data(bytes, &opt)
        .map_err(|e| format!("Failed to parse SVG: {e}"))?;
    let size = tree.size();
    let src_w = size.width().max(1.0) as f64;
    let src_h = size.height().max(1.0) as f64;
    let scale = (max_w as f64 / src_w).min(max_h as f64 / src_h).min(1.0);
    let out_w = (src_w * scale).round().max(1.0) as u32;
    let out_h = (src_h * scale).round().max(1.0) as u32;
    if (out_w as u64) * (out_h as u64) > MAX_IMAGE_PIXELS {
        return Err("SVG output dimensions exceed limit".to_string());
    }
    let mut pixmap = resvg::tiny_skia::Pixmap::new(out_w, out_h)
        .ok_or_else(|| "Failed to allocate SVG pixmap".to_string())?;
    let sx = out_w as f32 / size.width().max(1.0);
    let sy = out_h as f32 / size.height().max(1.0);
    resvg::render(
        &tree,
        resvg::tiny_skia::Transform::from_scale(sx, sy),
        &mut pixmap.as_mut(),
    );
    Ok(composite_premultiplied_rgba(pixmap.data(), out_w, out_h, bg))
}

fn encode_raster_to_rgb(
    bytes: &[u8],
    max_w: u32,
    max_h: u32,
    bg: [u8; 3],
) -> Result<RgbImage, String> {
    let mut reader = ImageReader::new(Cursor::new(bytes))
        .with_guessed_format()
        .map_err(|e| format!("Could not detect image format: {e}"))?;
    let mut limits = Limits::default();
    limits.max_image_width = Some(16384);
    limits.max_image_height = Some(16384);
    limits.max_alloc = Some(MAX_IMAGE_PIXELS * 4);
    reader.limits(limits.clone());
    let (src_w, src_h) = reader
        .into_dimensions()
        .map_err(|e| format!("Could not read image dimensions: {e}"))?;
    if src_w == 0 || src_h == 0 || (src_w as u64) * (src_h as u64) > MAX_IMAGE_PIXELS {
        return Err("Image dimensions exceed limit".to_string());
    }

    let mut reader = ImageReader::new(Cursor::new(bytes))
        .with_guessed_format()
        .map_err(|e| format!("Could not detect image format: {e}"))?;
    reader.limits(limits);
    let decoded: DynamicImage = reader
        .decode()
        .map_err(|e| format!("Could not decode image: {e}"))?;

    let (w, h) = decoded.dimensions();
    let scale = (max_w as f64 / w as f64).min(max_h as f64 / h as f64).min(1.0);
    let out_w = ((w as f64) * scale).round().max(1.0) as u32;
    let out_h = ((h as f64) * scale).round().max(1.0) as u32;
    let rgba = if out_w != w || out_h != h {
        image::imageops::resize(&decoded.to_rgba8(), out_w, out_h, FilterType::Triangle)
    } else {
        decoded.to_rgba8()
    };
    Ok(composite_straight_rgba(rgba.as_raw(), out_w, out_h, bg))
}

fn handle_image_encode(
    param: Value,
    cancel_flag: &AtomicBool,
) -> Result<(Value, Vec<u8>), String> {
    if cancel_flag.load(Ordering::Relaxed) {
        return Err("Cancelled".to_string());
    }
    let req: EncodeImageParams =
        serde_json::from_value(param).map_err(|e| format!("Invalid image.encode params: {e}"))?;
    let bytes = read_input_bytes(req.path.as_deref(), req.bytes_base64.as_deref())?;
    let max_w = req.max_width.unwrap_or(384).max(1);
    let max_h = req.max_height.unwrap_or(216).max(1);
    let bg = parse_background(req.background.as_deref());
    let rgb = if looks_like_svg(req.path.as_deref(), &bytes) {
        encode_svg_to_rgb(&bytes, max_w, max_h, bg)?
    } else {
        encode_raster_to_rgb(&bytes, max_w, max_h, bg)?
    };
    if cancel_flag.load(Ordering::Relaxed) {
        return Err("Cancelled".to_string());
    }
    if req.format.as_deref() == Some("webp") {
        return remote_webp(rgb, false, req.max_bytes);
    }
    let quality = req.quality.unwrap_or(60);
    let (jpeg, w, h) = encode_jpeg_bounded(rgb, quality, req.max_bytes)?;
    Ok((
        json!({
            "mime": "image/jpeg",
            "width": w,
            "height": h,
        }),
        jpeg,
    ))
}

fn dispatch_job(
    state: &SharedState,
    job: &Job,
) -> Result<(Value, Vec<u8>), String> {
    match job.method.as_str() {
        "slide.render" => handle_slide_render(state, job.param.clone(), &job.cancel_flag),
        "image.encode" => handle_image_encode(job.param.clone(), &job.cancel_flag),
        other => Err(format!("Method not found: {other}")),
    }
}

fn write_frame(out: &mut BufWriter<io::StdoutLock<'_>>, resp: &RpcResponse, bin: &[u8]) {
    let Ok(meta) = serde_json::to_vec(resp) else {
        return;
    };
    let Ok(meta_len) = u32::try_from(meta.len()) else {
        return;
    };
    let Ok(bin_len) = u32::try_from(bin.len()) else {
        return;
    };
    let _ = out.write_all(&meta_len.to_be_bytes());
    let _ = out.write_all(&meta);
    let _ = out.write_all(&bin_len.to_be_bytes());
    if !bin.is_empty() {
        let _ = out.write_all(bin);
    }
    let _ = out.flush();
}

fn send_frame(
    tx: &SyncSender<(RpcResponse, Vec<u8>)>,
    id: Value,
    result: Option<Value>,
    error: Option<RpcError>,
    bin: Vec<u8>,
) {
    let _ = tx.send((
        RpcResponse {
            jsonrpc: "2.0",
            id,
            result,
            error,
        },
        bin,
    ));
}

fn build_stored_zip(entries: &[(&str, &[u8])]) -> Vec<u8> {
    let mut out = Vec::new();
    let mut central = Vec::new();
    for &(name, data) in entries {
        let offset = out.len() as u32;
        let name_bytes = name.as_bytes();
        let name_len = name_bytes.len() as u16;
        let size = data.len() as u32;
        let crc = crc32fast::hash(data);

        out.extend_from_slice(&0x0403_4b50u32.to_le_bytes());
        out.extend_from_slice(&20u16.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&crc.to_le_bytes());
        out.extend_from_slice(&size.to_le_bytes());
        out.extend_from_slice(&size.to_le_bytes());
        out.extend_from_slice(&name_len.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(name_bytes);
        out.extend_from_slice(data);

        central.extend_from_slice(&0x0201_4b50u32.to_le_bytes());
        central.extend_from_slice(&20u16.to_le_bytes());
        central.extend_from_slice(&20u16.to_le_bytes());
        central.extend_from_slice(&0u16.to_le_bytes());
        central.extend_from_slice(&0u16.to_le_bytes());
        central.extend_from_slice(&0u16.to_le_bytes());
        central.extend_from_slice(&0u16.to_le_bytes());
        central.extend_from_slice(&crc.to_le_bytes());
        central.extend_from_slice(&size.to_le_bytes());
        central.extend_from_slice(&size.to_le_bytes());
        central.extend_from_slice(&name_len.to_le_bytes());
        central.extend_from_slice(&0u16.to_le_bytes());
        central.extend_from_slice(&0u16.to_le_bytes());
        central.extend_from_slice(&0u16.to_le_bytes());
        central.extend_from_slice(&0u16.to_le_bytes());
        central.extend_from_slice(&0u32.to_le_bytes());
        central.extend_from_slice(&offset.to_le_bytes());
        central.extend_from_slice(name_bytes);
    }
    let central_offset = out.len() as u32;
    let central_size = central.len() as u32;
    let count = entries.len() as u16;
    out.extend_from_slice(&central);
    out.extend_from_slice(&0x0605_4b50u32.to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes());
    out.extend_from_slice(&count.to_le_bytes());
    out.extend_from_slice(&count.to_le_bytes());
    out.extend_from_slice(&central_size.to_le_bytes());
    out.extend_from_slice(&central_offset.to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes());
    out
}

fn warm_system_fonts() -> Result<(), String> {
    const RELS: &[u8] = br#"<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/></Relationships>"#;
    const PRES: &[u8] = br#"<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst><p:sldSz cx="9144000" cy="6858000"/></p:presentation>"#;
    const SLIDE: &[u8] = br#"<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/><p:sp><p:nvSpPr><p:cNvPr id="2" name=""/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="127000" cy="127000"/></a:xfrm><a:prstGeom prst="rect"/></p:spPr><p:txBody><a:bodyPr/><a:p><a:r><a:t>A</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>"#;
    let bytes = build_stored_zip(&[
        ("ppt/_rels/presentation.xml.rels", RELS),
        ("ppt/presentation.xml", PRES),
        ("ppt/slides/slide1.xml", SLIDE),
    ]);
    let parser = PptxParser::from_bytes(bytes).map_err(|e| format!("Warmup open failed: {e}"))?;
    let opts = SlideRasterOptions {
        dpi: 1.0,
        fonts: Vec::new(),
        font_dirs: Vec::new(),
        system_fonts: true,
    };
    parser
        .render_slide(0, &opts)
        .map_err(|e| format!("Warmup render failed: {e}"))?;
    Ok(())
}

fn parse_font_dirs(args: &[String]) -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    let mut i = 0;
    while i < args.len() {
        if args[i] == "--font-dir" {
            if let Some(dir) = args.get(i + 1) {
                let p = PathBuf::from(dir);
                if p.is_dir() {
                    dirs.push(p);
                }
                i += 2;
                continue;
            }
        } else if let Some(dir) = args[i].strip_prefix("--font-dir=") {
            let p = PathBuf::from(dir);
            if p.is_dir() {
                dirs.push(p);
            }
        }
        i += 1;
    }
    dirs
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let font_dirs = parse_font_dirs(&args);

    let state = Arc::new(SharedState {
        font_dirs,
        decks: Mutex::new(DeckCache::new()),
        inflight_loads: Mutex::new(HashMap::new()),
        cancelled: Mutex::new(HashMap::new()),
        #[cfg(test)]
        deck_opens: AtomicU64::new(0),
    });
    let queue = Arc::new(BoundedQueue::new());
    let (tx, rx) = mpsc::sync_channel::<(RpcResponse, Vec<u8>)>(WRITER_CHANNEL_BOUND);

    let writer_handle = thread::spawn(move || {
        let stdout = io::stdout();
        let mut out = BufWriter::new(stdout.lock());
        while let Ok((resp, bin)) = rx.recv() {
            write_frame(&mut out, &resp, &bin);
        }
    });

    thread::spawn(|| {
        let _ = warm_system_fonts();
    });

    // Leave one worker available for stage images or another deck while the
    // navigator fills all four slots for the current presentation.
    let workers = MAX_PARALLEL_PPTX + 1;

    let mut handles = Vec::with_capacity(workers);
    for _ in 0..workers {
        let queue = Arc::clone(&queue);
        let state = Arc::clone(&state);
        let tx = tx.clone();
        handles.push(thread::spawn(move || {
            while let Some(job) = queue.pop() {
                let result = if job.cancel_flag.load(Ordering::Relaxed) {
                    Err("Cancelled".to_string())
                } else {
                    std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                        dispatch_job(&state, &job)
                    }))
                    .unwrap_or_else(|_| Err("Thumbnail renderer panicked".to_string()))
                };
                queue.finish(&job);
                state.cancelled.lock().unwrap().remove(&job.cancel_key);
                match result {
                    Ok((val, bin)) => send_frame(&tx, job.id, Some(val), None, bin),
                    Err(msg) => send_frame(
                        &tx,
                        job.id,
                        None,
                        Some(RpcError {
                            code: if msg == "Cancelled" { -32800 } else { -32000 },
                            message: msg,
                        }),
                        Vec::new(),
                    ),
                }
            }
        }));
    }

    let stdin = io::stdin();
    for line in stdin.lock().lines() {
        let Ok(line) = line else {
            break;
        };
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let req: RpcRequest = match serde_json::from_str(trimmed) {
            Ok(r) => r,
            Err(e) => {
                send_frame(
                    &tx,
                    Value::Null,
                    None,
                    Some(RpcError {
                        code: -32700,
                        message: format!("Parse error: {e}"),
                    }),
                    Vec::new(),
                );
                continue;
            }
        };

        let param = first_param(req.params);
        if req.method == "cancel" {
            if let Ok(c) = serde_json::from_value::<CancelParams>(param) {
                let key = id_key(&c.id);
                if let Some(flag) = state.cancelled.lock().unwrap().get(&key) {
                    flag.store(true, Ordering::Relaxed);
                }
                if let Some(evicted) = queue.cancel_queued(&key) {
                    state.cancelled.lock().unwrap().remove(&key);
                    send_frame(
                        &tx,
                        evicted.id,
                        None,
                        Some(RpcError {
                            code: -32800,
                            message: "Cancelled".to_string(),
                        }),
                        Vec::new(),
                    );
                }
            }
            continue;
        }

        let Some(id) = req.id else {
            continue;
        };

        if req.method == "ping" {
            send_frame(&tx, id, Some(json!({ "ok": true })), None, Vec::new());
            continue;
        }

        let cancel_key = id_key(&id);
        let cancel_flag = Arc::new(AtomicBool::new(false));
        state
            .cancelled
            .lock()
            .unwrap()
            .insert(cancel_key.clone(), Arc::clone(&cancel_flag));

        let is_high = param.get("priority").and_then(Value::as_str) == Some("high");
        let job = Job {
            id,
            method: req.method,
            param,
            cancel_key: cancel_key.clone(),
            cancel_flag,
        };
        if let Err(rejected) = queue.try_push(job, is_high) {
            state.cancelled.lock().unwrap().remove(&cancel_key);
            send_frame(
                &tx,
                rejected.id,
                None,
                Some(RpcError {
                    code: -32001,
                    message: "Thumbnail queue full".to_string(),
                }),
                Vec::new(),
            );
        }
    }

    queue.close();
    for handle in handles {
        let _ = handle.join();
    }
    drop(tx);
    let _ = writer_handle.join();
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH as EPOCH};

    fn test_state() -> SharedState {
        let font_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../../fonts/OfficeFallbacks");
        let font_dirs = if font_dir.is_dir() {
            vec![font_dir]
        } else {
            Vec::new()
        };
        SharedState {
            font_dirs,
            decks: Mutex::new(DeckCache::new()),
            inflight_loads: Mutex::new(HashMap::new()),
            cancelled: Mutex::new(HashMap::new()),
            deck_opens: AtomicU64::new(0),
        }
    }

    fn fixture_path(name: &str) -> PathBuf {
        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../../tests/fixtures/impress")
            .join(name)
    }

    #[test]
    fn renders_binary_ppt_from_path_and_bytes_in_slide_order() {
        let state = test_state();
        let path = fixture_path("builds.ppt");
        let flag = AtomicBool::new(false);
        let (_, png) = handle_slide_render(
            &state, json!({ "path": path, "slideIndex": 0, "width": 240 }), &flag,
        ).unwrap();
        let slide = image::load_from_memory(&png).unwrap().to_rgb8();
        assert_eq!(slide.dimensions(), (240, 135));
        assert_eq!(slide.get_pixel(40, 60).0, [0xe0, 0x30, 0x30]);
        assert_eq!(slide.get_pixel(175, 60).0, [0x30, 0x50, 0xe0]);
        let bytes = BASE64_STANDARD.encode(fs::read(path).unwrap());
        let (_, png) = handle_slide_render(
            &state, json!({ "bytesBase64": bytes, "slideIndex": 1, "width": 240 }), &flag,
        ).unwrap();
        let slide = image::load_from_memory(&png).unwrap().to_rgb8();
        assert_eq!(slide.get_pixel(100, 60).0, [0x20, 0xc0, 0x40]);
        assert!(handle_slide_render(
            &state, json!({ "bytesBase64": bytes, "slideIndex": 3 }), &flag,
        ).unwrap_err().contains("does not exist"));
    }

    #[test]
    fn renders_builds_pptx_to_raw_png_and_reuses_deck_cache() {
        let state = test_state();
        let path = fixture_path("builds.pptx");
        let flag = AtomicBool::new(false);

        let (meta, png_bytes) = handle_slide_render(
            &state,
            json!({ "path": path.to_string_lossy(), "slideIndex": 0, "width": 240 }),
            &flag,
        )
        .expect("slide.render should succeed");
        assert_eq!(meta["mime"], "image/png");
        let slide_w = meta["width"].as_u64().unwrap();
        let slide_h = meta["height"].as_u64().unwrap();
        assert!(slide_w > 0 && slide_h > 0);
        assert!(png_bytes.starts_with(b"\x89PNG\r\n\x1a\n"));

        let img = image::load_from_memory(&png_bytes).unwrap();
        assert_eq!(img.width(), 240);
        let expected_h = ((240.0 * slide_h as f64) / slide_w as f64).round() as u32;
        assert_eq!(img.height(), expected_h);
        assert!(
            img.to_rgb8().pixels().any(|p| p.0 != [255, 255, 255]),
            "rendered slide PNG must contain non-white pixels"
        );

        // Second slide from the same unchanged file hits the shared deck LRU without re-parsing.
        let (_meta2, png2) = handle_slide_render(
            &state,
            json!({ "path": path.to_string_lossy(), "slideIndex": 1, "width": 240 }),
            &flag,
        )
        .expect("second slide should render");
        assert!(png2.starts_with(b"\x89PNG\r\n\x1a\n"));
        assert_eq!(state.deck_opens.load(Ordering::Relaxed), 1);

        let err = handle_slide_render(
            &state,
            json!({ "path": path.to_string_lossy(), "slideIndex": 999, "width": 240 }),
            &flag,
        )
        .unwrap_err();
        assert!(err.contains("does not exist"));
    }

    #[test]
    fn desktop_webp_retains_full_width_slide_points_and_pixels() {
        let state = test_state();
        let flag = AtomicBool::new(false);
        for name in ["builds.pptx", "builds.ppt"] {
            let mut req = json!({ "path": fixture_path(name), "slideIndex": 0, "width": 640 });
            let (original, png) = handle_slide_render(&state, req.clone(), &flag).unwrap();
            req["format"] = json!("webp");
            let (meta, webp) = handle_slide_render(&state, req.clone(), &flag).unwrap();
            assert_eq!(meta["mime"], "image/webp");
            assert_eq!(meta["width"], original["width"]);
            assert_eq!(meta["height"], original["height"]);
            let image = image::load_from_memory_with_format(&webp, image::ImageFormat::WebP).unwrap();
            assert_eq!(image.dimensions(), (640, 360));
            assert_eq!(image.to_rgba8(), image::load_from_memory(&png).unwrap().to_rgba8());

            req["maxBytes"] = json!(24 * 1024);
            let (_, mobile) = handle_slide_render(&state, req, &flag).unwrap();
            assert_eq!(image::load_from_memory(&mobile).unwrap().dimensions(), (384, 216));
        }
    }

    #[test]
    fn renders_inherited_theme_picture_with_the_background_reference_color() {
        // Ion uses a duotone picture in the third background style. The
        // master maps bg2 to the dark theme color behind light foregrounds.
        let texture = encode_fast_png(&[128, 128, 128, 255], 1, 1).unwrap();
        let layout_rels = br#"<Relationships><Relationship Id="l" Type="/slideLayout" Target="../slideLayouts/layout.xml"/></Relationships>"#;
        let deck = build_stored_zip(&[
            ("ppt/presentation.xml", br#"<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
                <p:sldIdLst><p:sldId id="256" r:id="s1"/><p:sldId id="257" r:id="s2"/><p:sldId id="258" r:id="s3"/></p:sldIdLst>
            </p:presentation>"#),
            ("ppt/_rels/presentation.xml.rels", br#"<Relationships>
                <Relationship Id="s1" Type="/slide" Target="slides/slide1.xml"/>
                <Relationship Id="s2" Type="/slide" Target="slides/slide2.xml"/>
                <Relationship Id="s3" Type="/slide" Target="slides/slide3.xml"/>
            </Relationships>"#),
            ("ppt/slides/slide1.xml", br#"<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld/></p:sld>"#),
            ("ppt/slides/slide2.xml", br#"<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
                <p:cSld><p:bg><p:bgPr><a:solidFill><a:srgbClr val="EEF0FF"/></a:solidFill></p:bgPr></p:bg></p:cSld>
            </p:sld>"#),
            ("ppt/slides/slide3.xml", br#"<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
                <p:cSld/><p:clrMapOvr><a:overrideClrMapping bg2="accent1"/></p:clrMapOvr>
            </p:sld>"#),
            ("ppt/slides/_rels/slide1.xml.rels", layout_rels),
            ("ppt/slides/_rels/slide2.xml.rels", layout_rels),
            ("ppt/slides/_rels/slide3.xml.rels", br#"<Relationships>
                <Relationship Id="l" Type="/slideLayout" Target="../slideLayouts/layout.xml"/>
                <Relationship Id="c" Type="/chart" Target="../charts/chart1.xml"/>
            </Relationships>"#),
            ("ppt/charts/chart1.xml", br#"<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart"/>"#),
            ("ppt/slideLayouts/layout.xml", br#"<p:sldLayout xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld/></p:sldLayout>"#),
            ("ppt/slideLayouts/_rels/layout.xml.rels", br#"<Relationships><Relationship Id="m" Type="/slideMaster" Target="../slideMasters/master.xml"/></Relationships>"#),
            ("ppt/slideMasters/master.xml", br#"<p:sldMaster xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
                <p:cSld><p:bg><p:bgRef idx="1003"><a:schemeClr val="bg2"/></p:bgRef></p:bg></p:cSld>
                <p:clrMap bg2="dk2"/>
            </p:sldMaster>"#),
            ("ppt/slideMasters/_rels/master.xml.rels", br#"<Relationships><Relationship Id="t" Type="/theme" Target="../theme/ion.xml"/></Relationships>"#),
            ("ppt/theme/ion.xml", br#"<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
                <a:themeElements>
                    <a:clrScheme>
                        <a:dk2><a:srgbClr val="0E5580"/></a:dk2>
                        <a:accent1><a:srgbClr val="823459"/></a:accent1>
                    </a:clrScheme>
                    <a:fmtScheme><a:bgFillStyleLst>
                        <a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill><a:noFill/>
                        <a:blipFill><a:blip r:embed="pic"><a:duotone><a:schemeClr val="phClr"/><a:schemeClr val="phClr"/></a:duotone></a:blip></a:blipFill>
                    </a:bgFillStyleLst></a:fmtScheme>
                </a:themeElements>
            </a:theme>"#),
            ("ppt/theme/_rels/ion.xml.rels", br#"<Relationships><Relationship Id="pic" Type="/image" Target="../media/texture.png"/></Relationships>"#),
            ("ppt/media/texture.png", &texture),
        ]);
        let state = test_state();
        let bytes = BASE64_STANDARD.encode(deck);
        for (index, color) in [
            (0, [0x0e, 0x55, 0x80]), // Master color map
            (1, [0xee, 0xf0, 0xff]), // Explicit slide background
            (2, [0x82, 0x34, 0x59]), // Slide color map override
        ] {
            let (_, png) = handle_slide_render(
                &state,
                json!({ "bytesBase64": bytes, "slideIndex": index, "width": 120 }),
                &AtomicBool::new(false),
            )
            .unwrap();
            let slide = image::load_from_memory(&png).unwrap().to_rgb8();
            assert_eq!(slide.get_pixel(5, 5).0, color, "slide {index}");
        }
    }

    #[test]
    fn deck_cache_invalidates_when_file_changes() {
        let state = test_state();
        let flag = AtomicBool::new(false);
        let tmp = std::env::temp_dir().join(format!(
            "ems-rust-cache-inval-{}.pptx",
            SystemTime::now().duration_since(EPOCH).unwrap().as_nanos()
        ));
        fs::copy(fixture_path("builds.pptx"), &tmp).unwrap();

        let _ = handle_slide_render(
            &state,
            json!({ "path": tmp.to_string_lossy(), "slideIndex": 0, "width": 160 }),
            &flag,
        )
        .unwrap();
        assert_eq!(state.deck_opens.load(Ordering::Relaxed), 1);

        fs::copy(fixture_path("mixed-builds.pptx"), &tmp).unwrap();
        let _ = handle_slide_render(
            &state,
            json!({ "path": tmp.to_string_lossy(), "slideIndex": 0, "width": 160 }),
            &flag,
        )
        .unwrap();
        assert_eq!(state.deck_opens.load(Ordering::Relaxed), 2);
        let _ = fs::remove_file(&tmp);
    }

    #[test]
    fn queued_slides_leave_workers_free_for_other_decks_and_images() {
        let queue = BoundedQueue::new();
        let enqueue = |id: u32, method: &str, path: &str, high| {
            let job = Job {
                id: json!(id),
                method: method.into(),
                param: json!({ "path": path }),
                cancel_key: format!("n:{id}"),
                cancel_flag: Arc::new(AtomicBool::new(false)),
            };
            assert!(queue.try_push(job, high).is_ok());
        };
        let mut active = Vec::new();
        for id in 10..14 {
            enqueue(id, "slide.render", "a.pptx", false);
            enqueue(id + 100, "image.encode", "stage.png", false);
            let slide = queue.pop().unwrap();
            assert_eq!(slide.id, json!(id));
            active.push(slide);
            assert_eq!(queue.pop().unwrap().id, json!(id + 100));
        }
        enqueue(2, "slide.render", "a.pptx", true);
        enqueue(3, "slide.render", "a.pptx", false);
        enqueue(4, "slide.render", "b.pptx", false);
        enqueue(5, "image.encode", "stage.png", true);
        assert_eq!(queue.pop().unwrap().id, json!(5));
        let other = queue.pop().unwrap();
        assert_eq!(other.id, json!(4));
        assert_eq!(queue.cancel_queued("n:3").unwrap().id, json!(3));
        for slide in &active {
            queue.finish(slide);
        }
        queue.finish(&other);
        queue.close();
        let resumed = queue.pop().unwrap();
        assert_eq!(resumed.id, json!(2));
        queue.finish(&resumed);
        assert!(queue.pop().is_none());
    }

    #[test]
    fn changed_open_file_is_rejected_before_parsing() {
        let path = std::env::temp_dir().join(format!("ems-read-{}.pptx", std::process::id()));
        fs::write(&path, b"first").unwrap();
        let mut file = fs::File::open(&path).unwrap();
        let key = stat_deck_key(&path, &file).unwrap();
        fs::write(&path, b"second").unwrap();
        let result = read_deck_version(&mut file, &key);
        drop(file);
        fs::remove_file(path).unwrap();
        assert!(result.unwrap_err().contains("changed"));
    }

    #[test]
    fn bounded_queue_evicts_cancelled_jobs() {
        let queue = BoundedQueue::new();
        for i in 0..MAX_QUEUED_JOBS {
            let key = format!("n:{i}");
            let job = Job {
                id: json!(i),
                method: "slide.render".to_string(),
                param: Value::Null,
                cancel_key: key,
                cancel_flag: Arc::new(AtomicBool::new(false)),
            };
            assert!(queue.try_push(job, false).is_ok());
        }
        let overflow = Job {
            id: json!(999),
            method: "slide.render".to_string(),
            param: Value::Null,
            cancel_key: "n:999".to_string(),
            cancel_flag: Arc::new(AtomicBool::new(false)),
        };
        assert!(queue.try_push(overflow, false).is_err());
        let evicted = queue.cancel_queued("n:5").expect("job 5 should be queued");
        assert_eq!(evicted.id, json!(5));
        let replacement = Job {
            id: json!(1000),
            method: "slide.render".to_string(),
            param: Value::Null,
            cancel_key: "n:1000".to_string(),
            cancel_flag: Arc::new(AtomicBool::new(false)),
        };
        assert!(queue.try_push(replacement, true).is_ok());
        let first = queue.pop().unwrap();
        assert_eq!(first.id, json!(1000));
    }

    #[test]
    fn concurrent_first_loads_single_flight_per_deck() {
        let state = Arc::new(test_state());
        let path = fixture_path("builds.pptx");
        let path_str = path.to_string_lossy().to_string();
        let barrier = Arc::new(std::sync::Barrier::new(4));
        let mut handles = Vec::new();
        for _ in 0..4 {
            let state = Arc::clone(&state);
            let p = path_str.clone();
            let b = Arc::clone(&barrier);
            handles.push(thread::spawn(move || {
                b.wait();
                load_cached_deck(&state, &p).unwrap().parser
            }));
        }
        let parsers: Vec<_> = handles.into_iter().map(|h| h.join().unwrap()).collect();
        assert_eq!(state.deck_opens.load(Ordering::Relaxed), 1);
        assert!(parsers.windows(2).all(|w| Arc::ptr_eq(&w[0], &w[1])));
    }

    #[test]
    fn warm_system_fonts_succeeds() {
        warm_system_fonts().expect("synthetic warmup PPTX should parse and rasterize");
    }

    #[test]
    fn renders_mixed_builds_and_jpeg_within_max_bytes() {
        let state = test_state();
        let path = fixture_path("mixed-builds.pptx");
        let flag = AtomicBool::new(false);
        let (meta, jpg_bytes) = handle_slide_render(
            &state,
            json!({
                "path": path.to_string_lossy(),
                "slideIndex": 0,
                "maxWidth": 384,
                "maxHeight": 216,
                "format": "jpeg",
                "quality": 60,
                "maxBytes": 24 * 1024,
                "background": "white",
            }),
            &flag,
        )
        .expect("jpeg slide.render should succeed");
        assert_eq!(meta["mime"], "image/jpeg");
        assert!(jpg_bytes.starts_with(&[0xFF, 0xD8, 0xFF]));
        assert!(jpg_bytes.len() <= 24 * 1024);
    }

    #[test]
    fn remote_webp_preserves_slide_pixels_and_bounds_detailed_images() {
        let slide = RgbImage::from_fn(384, 216, |x, y| {
            if x == y { Rgb([0, 0, 0]) } else { Rgb([255, 255, 255]) }
        });
        let (meta, bytes) = remote_webp(slide.clone(), true, None).unwrap();
        assert_eq!(meta["mime"], "image/webp");
        assert_eq!(image::load_from_memory(&bytes).unwrap().to_rgb8(), slide);

        // Incompressible pixels exercise the byte cap even when the caller
        // supplies a larger limit.
        let mut noise = slide;
        let mut seed = 1u32;
        for byte in noise.as_mut() {
            seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
            *byte = (seed >> 24) as u8;
        }
        let (meta, bytes) = remote_webp(noise, true, Some(usize::MAX)).unwrap();
        assert!(bytes.len() <= 24 * 1024);
        let (w, h) = image::load_from_memory(&bytes).unwrap().dimensions();
        assert_eq!((w, h), (192, 108));
        assert_eq!(meta["width"], w);
        assert_eq!(meta["height"], h);
        assert!(remote_webp(RgbImage::new(1, 1), true, Some(1)).is_err());
    }

    #[test]
    fn encodes_png_and_svg_images_with_requested_background() {
        let flag = AtomicBool::new(false);
        let mut png_buf = Vec::new();
        let mut img = image::RgbaImage::new(64, 32);
        for p in img.pixels_mut() {
            *p = image::Rgba([0, 0, 0, 0]);
        }
        img.write_to(&mut Cursor::new(&mut png_buf), image::ImageFormat::Png)
            .unwrap();

        let (_meta, jpg_bytes) = handle_image_encode(
            json!({
                "bytesBase64": BASE64_STANDARD.encode(&png_buf),
                "maxWidth": 32,
                "maxHeight": 32,
                "quality": 86,
                "background": "black",
            }),
            &flag,
        )
        .unwrap();
        let decoded = image::load_from_memory(&jpg_bytes).unwrap().to_rgb8();
        assert_eq!(decoded.width(), 32);
        assert_eq!(decoded.height(), 16);
        assert_eq!(decoded.get_pixel(0, 0).0, [0, 0, 0]);

        let svg = br#"<svg xmlns="http://www.w3.org/2000/svg" width="100" height="50"><rect width="100" height="50" fill="rgb(0,0,255)"/></svg>"#;
        let (_svg_meta, svg_jpg) = handle_image_encode(
            json!({
                "bytesBase64": BASE64_STANDARD.encode(svg),
                "maxWidth": 80,
                "maxHeight": 80,
                "quality": 80,
                "background": "white",
            }),
            &flag,
        )
        .unwrap();
        let svg_decoded = image::load_from_memory(&svg_jpg).unwrap().to_rgb8();
        assert_eq!(svg_decoded.width(), 80);
        assert_eq!(svg_decoded.height(), 40);
        let px = svg_decoded.get_pixel(40, 20).0;
        assert!(px[2] > 200 && px[0] < 50 && px[1] < 50);
    }
}

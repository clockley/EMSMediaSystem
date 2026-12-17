// Give undoc a slide-local package with thumbnail-sized pictures and
// backgrounds that match the presentation viewer.
// The original parser remains authoritative for slide order and fallback.
use std::collections::{HashMap, VecDeque};
use std::io::Cursor;
use std::sync::{Arc, Mutex, OnceLock};

use image::ImageReader;
use undoc::{pptx::PptxParser, OoxmlContainer};

const PRESENTATION: &str = "ppt/presentation.xml";
const MAX_CACHE_BYTES: usize = 8 * 1024 * 1024;
const MAX_PACKAGE_BYTES: usize = 24 * 1024 * 1024;

// undoc resolves pictures on slides, layouts and masters, but not relationships
// owned by the theme. For a picture background (e.g. Ion's duotone texture),
// use the bgRef color like the viewer does. Keeping the style slot and phClr
// lets undoc apply the master color map and any slide-specific overrides.
fn thumbnail_theme(xml: String) -> Option<Vec<u8>> {
    const DRAWING: &str = "http://schemas.openxmlformats.org/drawingml/2006/main";
    const REFERENCE_FILL: &str = r#"<a:solidFill><a:schemeClr val="phClr"/></a:solidFill>"#;
    if !xml.contains("blipFill") {
        return Some(xml.into_bytes());
    }
    let doc = roxmltree::Document::parse(&xml).ok()?;
    let Some(styles) = doc
        .descendants()
        .find(|n| n.has_tag_name((DRAWING, "bgFillStyleLst")))
    else {
        return Some(xml.into_bytes());
    };
    let mut result = String::with_capacity(xml.len());
    let mut start = 0;
    for fill in styles
        .children()
        .filter(|n| n.has_tag_name((DRAWING, "blipFill")))
    {
        result.push_str(&xml[start..fill.range().start]);
        result.push_str(REFERENCE_FILL);
        start = fill.range().end;
    }
    result.push_str(&xml[start..]);
    Some(result.into_bytes())
}

// A slide owns just the parts it needs. Only extraction uses the shared ZIP cursor.
pub struct Slide {
    files: HashMap<String, Vec<u8>>,
    pictures: Vec<(String, Arc<Picture>)>,
}

struct Picture {
    original: Mutex<Option<Vec<u8>>>,
    preview: OnceLock<Option<Vec<u8>>>,
    original_size: usize,
}

impl Picture {
    fn bytes(&self) -> Option<&[u8]> {
        self.preview
            .get_or_init(|| {
                let bytes = self.original.lock().ok()?.take()?;
                let image = image::load_from_memory(&bytes).ok()?;
                let small = image.thumbnail(960, 960).into_rgba8();
                super::encode_fast_png(&small, small.width(), small.height()).ok()
            })
            .as_deref()
    }

    fn size(&self) -> usize {
        match self.preview.get() {
            Some(Some(data)) => data.len(),
            Some(None) => 0,
            None => self.original_size.max(4 * 1024 * 1024),
        }
    }
}

impl Slide {
    pub fn into_parser(self) -> Option<PptxParser> {
        let mut entries: Vec<_> = self
            .files
            .iter()
            .map(|(name, data)| (name.as_str(), data.as_slice()))
            .collect();
        let mut total: usize = entries.iter().map(|(_, data)| data.len()).sum();
        for (path, picture) in &self.pictures {
            let bytes = picture.bytes()?;
            total += bytes.len();
            if total > MAX_PACKAGE_BYTES {
                return None;
            }
            entries.push((path.as_str(), bytes));
        }
        PptxParser::from_bytes(super::build_stored_zip(&entries)).ok()
    }
}

#[derive(Default)]
pub struct Cache {
    pictures: VecDeque<(String, Arc<Picture>)>,
}

impl Cache {
    fn add_picture(
        &mut self,
        container: &OoxmlContainer,
        path: String,
        slide: &mut Slide,
    ) -> Option<usize> {
        let pictures = &mut self.pictures;
        if let Some(pos) = pictures.iter().position(|(key, _)| key == &path) {
            let entry = pictures.remove(pos)?;
            slide.pictures.push(entry.clone());
            pictures.push_front(entry);
            return Some(0);
        }
        let bytes = container.read_binary(&path).ok()?;
        let size = bytes.len();
        if !bytes.starts_with(b"\x89PNG") && !bytes.starts_with(&[0xff, 0xd8]) {
            // Pass through other image types without losing the theme fix.
            slide.files.insert(path, bytes);
            return Some(size);
        }
        let (w, h) = ImageReader::new(Cursor::new(&bytes))
            .with_guessed_format()
            .ok()?
            .into_dimensions()
            .ok()?;
        let pixels = u64::from(w) * u64::from(h);
        if pixels < 2_000_000 || pixels > super::MAX_IMAGE_PIXELS {
            slide.files.insert(path, bytes);
            return Some(size);
        }
        let picture = Arc::new(Picture {
            original_size: size,
            original: Mutex::new(Some(bytes)),
            preview: OnceLock::new(),
        });
        if picture.size() <= MAX_CACHE_BYTES {
            while pictures.len() >= 128
                || pictures.iter().map(|(_, data)| data.size()).sum::<usize>() + picture.size()
                    > MAX_CACHE_BYTES
            {
                pictures.pop_back()?;
            }
            pictures.push_front((path.clone(), picture.clone()));
        }
        slide.pictures.push((path, picture));
        Some(size)
    }

    pub fn extract(&mut self, parser: &PptxParser, index: usize) -> Option<Slide> {
        let container = parser.container();
        let presentation = container.read_xml(PRESENTATION).ok()?;
        let doc = roxmltree::Document::parse(&presentation).ok()?;
        let slide = doc
            .descendants()
            .filter(|n| n.has_tag_name("sldId"))
            .nth(index)?;
        let id = slide
            .attributes()
            .find(|a| a.name() == "id" && a.namespace().is_some())?
            .value();
        let rels = container
            .read_required_relationships_for_part(PRESENTATION)
            .ok()?;
        let target = rels.get(id)?;
        if target.external {
            return None;
        }
        let slide_path = OoxmlContainer::resolve_path(PRESENTATION, &target.target);
        let mut parts = vec![(slide_path.clone(), false)];
        for rel in rels.by_id.values() {
            if !rel.external && rel.rel_type.ends_with("/tableStyles") {
                parts.push((
                    OoxmlContainer::resolve_path(PRESENTATION, &rel.target),
                    false,
                ));
            }
        }
        let mut slide = Slide {
            files: HashMap::new(),
            pictures: Vec::new(),
        };
        let mut size = 0;
        while let Some((part, is_theme)) = parts.pop() {
            if slide.files.contains_key(&part) {
                continue;
            }
            if slide.files.len() + slide.pictures.len() >= 128 || part.len() > 4096 {
                return None;
            }
            let (dir, name) = part.rsplit_once('/')?;
            let rel_path = format!("{dir}/_rels/{name}.rels");
            // Theme pictures are never decoded by undoc. Avoid copying or
            // downsampling them just to discard them during rendering.
            if !is_theme && container.exists(&rel_path) {
                let relationships = container.read_optional_relationships_for_part(&part).ok()?;
                for rel in relationships.by_id.values().filter(|rel| !rel.external) {
                    let path = OoxmlContainer::resolve_path(&part, &rel.target);
                    match rel.rel_type.rsplit('/').next()? {
                        "slideLayout" if part == slide_path => parts.push((path, false)),
                        "slideMaster" | "chart" | "diagramData" | "diagramDrawing" => {
                            parts.push((path, false))
                        }
                        "theme" => parts.push((path, true)),
                        "image" if !slide.files.contains_key(&path) => {
                            if slide.files.len() + slide.pictures.len() >= 128
                                || path.len() > 4096
                                || !path.starts_with("ppt/media/")
                            {
                                return None;
                            }
                            if !slide.pictures.iter().any(|(key, _)| key == &path) {
                                size += self.add_picture(container, path, &mut slide)?;
                                if size > MAX_PACKAGE_BYTES {
                                    return None;
                                }
                            }
                        }
                        _ => {}
                    }
                }
                let data = container.read_binary(&rel_path).ok()?;
                size += data.len();
                slide.files.insert(rel_path, data);
            }
            let data = if is_theme {
                thumbnail_theme(container.read_xml(&part).ok()?)?
            } else {
                container.read_binary(&part).ok()?
            };
            size += data.len();
            if size > MAX_PACKAGE_BYTES {
                return None;
            }
            slide.files.insert(part, data);
        }
        for path in [PRESENTATION, "ppt/_rels/presentation.xml.rels"] {
            let data = container.read_binary(path).ok()?;
            size += data.len();
            if size > MAX_PACKAGE_BYTES {
                return None;
            }
            slide.files.insert(path.to_owned(), data);
        }
        Some(slide)
    }
}

//! Thumbnails for PowerPoint 97–2003. PptParser supplies slides in presentation
//! order and extracts paragraphs, tables and embedded pictures. Its document
//! model omits page extents and OfficeArt primitives, so read those records
//! from the same binary stream when composing the preview.
use std::collections::HashMap;
use std::fmt::Write;
use std::io::{Cursor, Read};
use std::sync::{Arc, OnceLock};

use base64::{engine::general_purpose::STANDARD, Engine};
use resvg::{tiny_skia, usvg};
use undoc::ppt::PptParser;
use undoc::raster::{RasteredSlide, SlideRasterOptions};
use undoc::{Block, Document};

#[derive(Clone, Copy)]
struct Record<'a> {
    kind: u16,
    instance: u16,
    data: &'a [u8],
}

fn records(mut bytes: &[u8]) -> impl Iterator<Item = Record<'_>> {
    std::iter::from_fn(move || {
        let info = u16::from_le_bytes(bytes.get(..2)?.try_into().ok()?);
        let kind = u16::from_le_bytes(bytes.get(2..4)?.try_into().ok()?);
        let length = word(bytes, 4)? as usize;
        let (data, rest) = bytes.get(8..)?.split_at_checked(length)?;
        bytes = rest;
        Some(Record {
            kind,
            instance: info >> 4,
            data,
        })
    })
}

fn word(bytes: &[u8], at: usize) -> Option<u32> {
    Some(u32::from_le_bytes(bytes.get(at..at + 4)?.try_into().ok()?))
}

fn child(record: Record<'_>, kind: u16) -> Option<Record<'_>> {
    records(record.data).find(|r| r.kind == kind)
}

fn record_at(stream: &[u8], at: u32, kind: u16) -> Option<Record<'_>> {
    records(stream.get(at as usize..)?)
        .next()
        .filter(|r| r.kind == kind)
}

#[derive(Default)]
struct Drawing {
    shapes: String,
}

fn add_shapes(container: Record<'_>, drawing: &mut Drawing, depth: u8) {
    if depth > 32 {
        return;
    }
    for r in records(container.data) {
        match r.kind {
            0xF002 | 0xF003 => add_shapes(r, drawing, depth + 1),
            0xF004 => {
                let Some(shape) = child(r, 0xF00A) else {
                    continue;
                };
                let Some(anchor) = child(r, 0xF010) else {
                    continue;
                };
                // PPT's compact client anchor stores top, left, right, bottom.
                let coords: Vec<i32> = match anchor.data.len() {
                    8 => anchor
                        .data
                        .chunks_exact(2)
                        .map(|b| i16::from_le_bytes([b[0], b[1]]) as i32)
                        .collect(),
                    16 => anchor
                        .data
                        .chunks_exact(4)
                        .map(|b| i32::from_le_bytes(b.try_into().unwrap()))
                        .collect(),
                    _ => continue,
                };
                let [top, left, right, bottom] = coords[..] else {
                    continue;
                };
                let w = i64::from(right) - i64::from(left);
                let h = i64::from(bottom) - i64::from(top);
                if w <= 0 || h <= 0 {
                    continue;
                }
                let Some(props) = child(r, 0xF00B) else {
                    continue;
                };
                let mut fill = None;
                for entry in props.data.chunks_exact(6).take(props.instance as usize) {
                    let id = u16::from_le_bytes([entry[0], entry[1]]) & 0x3fff;
                    if id == 0x181 && entry[5] == 0 {
                        fill = Some(format!("#{:02x}{:02x}{:02x}", entry[2], entry[3], entry[4]));
                    }
                    if id == 0x1bf && word(entry, 2).is_some_and(|f| f & 0x100010 == 0x100000) {
                        fill = None;
                        break;
                    }
                }
                let Some(color) = fill else { continue };
                match shape.instance {
                    1 | 2 => {
                        let _ = write!(
                            drawing.shapes,
                            r#"<rect x="{left}" y="{top}" width="{w}" height="{h}" fill="{color}"/>"#
                        );
                    }
                    3 => {
                        let _ = write!(
                            drawing.shapes,
                            r#"<ellipse cx="{}" cy="{}" rx="{}" ry="{}" fill="{color}"/>"#,
                            left as f64 + w as f64 / 2.,
                            top as f64 + h as f64 / 2.,
                            w as f64 / 2.,
                            h as f64 / 2.
                        );
                    }
                    _ => {}
                }
            }
            _ => {}
        }
    }
}

struct Layout {
    width: u32,
    height: u32,
    slides: Vec<Drawing>,
}

impl Layout {
    fn read(bytes: &[u8]) -> Option<Self> {
        let mut file = cfb::CompoundFile::open(Cursor::new(bytes)).ok()?;
        let mut current = Vec::new();
        file.open_stream("/Current User")
            .ok()?
            .read_to_end(&mut current)
            .ok()?;
        let mut stream = Vec::new();
        file.open_stream("/PowerPoint Document")
            .ok()?
            .read_to_end(&mut stream)
            .ok()?;
        let mut edit_at = word(&current, 16)?;
        let mut offsets = HashMap::new();
        let document_id = word(record_at(&stream, edit_at, 0x0ff5)?.data, 16)?;
        // Resolve slide IDs through the current edit chain. Physical slide
        // record order can include deleted slides and older saved revisions.
        loop {
            let edit = record_at(&stream, edit_at, 0x0ff5)?;
            let directory = record_at(&stream, word(edit.data, 12)?, 0x1772)?;
            let mut words = directory
                .data
                .chunks_exact(4)
                .map(|v| u32::from_le_bytes(v.try_into().unwrap()));
            while let Some(run) = words.next() {
                for i in 0..(run >> 20) {
                    offsets.entry((run & 0xfffff) + i).or_insert(words.next()?);
                }
            }
            let previous = word(edit.data, 8)?;
            if previous == 0 {
                break;
            }
            if previous >= edit_at {
                return None;
            }
            edit_at = previous;
        }
        let doc = record_at(&stream, *offsets.get(&document_id)?, 1000)?;
        let size = child(doc, 1001)?;
        let (width, height) = (word(size.data, 0)?, word(size.data, 4)?);
        if width == 0 || height == 0 {
            return None;
        }
        let list = records(doc.data).find(|r| r.kind == 4080 && r.instance == 0)?;
        let slides = records(list.data)
            .filter(|r| r.kind == 1011)
            .map(|r| {
                let drawing = word(r.data, 0)
                    .and_then(|id| offsets.get(&id))
                    .and_then(|at| record_at(&stream, *at, 1006))
                    .and_then(|slide| child(slide, 1036));
                let mut result = Drawing::default();
                if let Some(drawing) = drawing {
                    add_shapes(drawing, &mut result, 0);
                }
                result
            })
            .collect();
        Some(Self {
            width,
            height,
            slides,
        })
    }
}

pub struct Deck {
    pub document: Document,
    layout: Layout,
}

impl Deck {
    pub fn open(bytes: Vec<u8>) -> Result<Self, String> {
        let layout = Layout::read(&bytes);
        let document = PptParser::from_bytes(bytes)
            .and_then(|mut p| p.parse())
            .map_err(|e| format!("Failed to open PPT deck: {e}"))?;
        Ok(Self {
            document,
            layout: layout.unwrap_or(Layout {
                width: 5760,
                height: 4320,
                slides: vec![],
            }),
        })
    }

    pub fn size_emu(&self) -> (u64, u64) {
        // One PowerPoint master unit is 1/576 inch.
        let emu = |v| u64::from(v) * 3175 / 2;
        (emu(self.layout.width), emu(self.layout.height))
    }

    pub fn render_slide(
        &self,
        index: usize,
        options: &SlideRasterOptions,
    ) -> Result<RasteredSlide, String> {
        let section = self
            .document
            .sections
            .get(index)
            .ok_or_else(|| format!("Slide {index} does not exist"))?;
        let (w, h) = (self.layout.width, self.layout.height);
        let width = (w as f64 * options.dpi as f64 / 576.).round().max(1.) as u32;
        let height = (h as f64 * options.dpi as f64 / 576.).round().max(1.) as u32;
        if u64::from(width) * u64::from(height) > super::MAX_IMAGE_PIXELS {
            return Err("Invalid thumbnail dimensions".into());
        }
        let mut svg = format!(
            r#"<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="{width}" height="{height}" viewBox="0 0 {w} {h}"><rect width="{w}" height="{h}" fill="white"/>"#
        );
        if let Some(drawing) = self.layout.slides.get(index) {
            svg.push_str(&drawing.shapes);
        }
        // PptParser exposes content blocks in drawing order, without their
        // text-box or picture bounds. Lay these out inside the thumbnail.
        let row = h as f64 * 0.92 / section.content.len().max(1) as f64;
        let margin = w as f64 * 0.04;
        for (i, block) in section.content.iter().enumerate() {
            let y = h as f64 * 0.04 + i as f64 * row;
            let text = match block {
                Block::Paragraph(p) => p.plain_text(),
                Block::Table(t) => t.plain_text(),
                Block::Image { resource_id, .. } => {
                    if let Some(resource) = self.document.resources.get(resource_id) {
                        if let Some(
                            mime @ ("image/jpeg" | "image/png" | "image/gif" | "image/webp"),
                        ) = resource.mime_type.as_deref()
                        {
                            let _ = write!(
                                svg,
                                r#"<image x="{margin}" y="{y}" width="{}" height="{row}" xlink:href="data:{mime};base64,{}"/>"#,
                                w as f64 - 2. * margin,
                                STANDARD.encode(&resource.data)
                            );
                        }
                    }
                    continue;
                }
                _ => continue,
            };
            let lines = text.lines().count().max(1) as f64;
            let longest = text
                .lines()
                .map(|s| s.chars().count())
                .max()
                .unwrap_or(1)
                .max(1) as f64;
            let size = (row / lines * 0.8)
                .min(h as f64 / 12.)
                .min((w as f64 - 2. * margin) / (longest * 0.65));
            for (line, content) in text.lines().enumerate() {
                let content = content
                    .replace('&', "&amp;")
                    .replace('<', "&lt;")
                    .replace('>', "&gt;");
                let _ = write!(
                    svg,
                    r#"<text x="{margin}" y="{}" font-size="{size}" font-family="sans-serif">{content}</text>"#,
                    y + (line + 1) as f64 * size
                );
            }
        }
        svg.push_str("</svg>");
        static FONTS: OnceLock<Arc<usvg::fontdb::Database>> = OnceLock::new();
        let opts = usvg::Options {
            fontdb: FONTS
                .get_or_init(|| {
                    let mut db = usvg::fontdb::Database::new();
                    db.load_system_fonts();
                    for dir in &options.font_dirs {
                        db.load_fonts_dir(dir);
                    }
                    if db
                        .faces()
                        .any(|face| face.families.iter().any(|(name, _)| name == "Arimo"))
                    {
                        db.set_sans_serif_family("Arimo");
                    }
                    Arc::new(db)
                })
                .clone(),
            ..Default::default()
        };
        let tree = usvg::Tree::from_str(&svg, &opts).map_err(|e| e.to_string())?;
        let mut pixels =
            tiny_skia::Pixmap::new(width, height).ok_or("Invalid PPT raster dimensions")?;
        resvg::render(
            &tree,
            tiny_skia::Transform::identity(),
            &mut pixels.as_mut(),
        );
        Ok(RasteredSlide {
            width,
            height,
            rgba: pixels.take(),
            gaps: Default::default(),
            substituted_text_runs: 0,
        })
    }
}

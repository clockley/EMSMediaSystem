use std::io::{BufReader, Read, Write};
use std::path::PathBuf;
use std::process::{Command, Stdio};

use serde_json::{json, Value};

fn read_binary_frame(stdout: &mut BufReader<std::process::ChildStdout>) -> (Value, Vec<u8>) {
    let mut len_buf = [0u8; 4];
    stdout.read_exact(&mut len_buf).expect("read meta length");
    let meta_len = u32::from_be_bytes(len_buf) as usize;
    let mut meta_bytes = vec![0u8; meta_len];
    stdout.read_exact(&mut meta_bytes).expect("read meta json");

    stdout.read_exact(&mut len_buf).expect("read binary length");
    let bin_len = u32::from_be_bytes(len_buf) as usize;
    let mut bin_bytes = vec![0u8; bin_len];
    if bin_len > 0 {
        stdout.read_exact(&mut bin_bytes).expect("read binary payload");
    }

    let meta: Value = serde_json::from_slice(&meta_bytes).expect("valid meta json");
    (meta, bin_bytes)
}

#[test]
fn stdio_binary_framed_render_and_encode() {
    let bin = env!("CARGO_BIN_EXE_pptx-thumbnail-rpc");
    let fixture = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../tests/fixtures/impress/builds.pptx");
    let font_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../fonts/OfficeFallbacks");

    let mut cmd = Command::new(bin);
    if font_dir.is_dir() {
        cmd.arg("--font-dir").arg(&font_dir);
    }
    let mut child = cmd
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .spawn()
        .expect("spawn pptx-thumbnail-rpc");

    let mut stdin = child.stdin.take().unwrap();
    let mut stdout = BufReader::new(child.stdout.take().unwrap());

    let send = |stdin: &mut std::process::ChildStdin, msg: Value| {
        let line = serde_json::to_string(&msg).unwrap();
        stdin.write_all(line.as_bytes()).unwrap();
        stdin.write_all(b"\n").unwrap();
        stdin.flush().unwrap();
    };

    send(&mut stdin, json!({ "jsonrpc": "2.0", "id": 1, "method": "ping", "params": [] }));
    let (ping, ping_bin) = read_binary_frame(&mut stdout);
    assert_eq!(ping["id"], 1);
    assert_eq!(ping["result"]["ok"], true);
    assert!(ping_bin.is_empty());

    send(
        &mut stdin,
        json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "slide.render",
            "params": [{ "path": fixture, "slideIndex": 0, "width": 240, "format": "png" }]
        }),
    );
    let (rendered, png) = read_binary_frame(&mut stdout);
    assert_eq!(rendered["id"], 2);
    assert!(rendered["error"].is_null(), "render error: {rendered:?}");
    assert_eq!(rendered["result"]["mime"], "image/png");
    assert!(rendered["result"].get("dataBase64").is_none());
    assert!(png.starts_with(b"\x89PNG\r\n\x1a\n"));

    let svg = br##"<svg xmlns="http://www.w3.org/2000/svg" width="60" height="30"><rect width="60" height="30" fill="#00ff00"/></svg>"##;
    use base64::Engine as _;
    send(
        &mut stdin,
        json!({
            "jsonrpc": "2.0",
            "id": 3,
            "method": "image.encode",
            "params": [{
                "bytesBase64": base64::engine::general_purpose::STANDARD.encode(svg),
                "maxWidth": 60,
                "maxHeight": 30,
                "quality": 80,
                "background": "black"
            }]
        }),
    );
    let (encoded, jpeg) = read_binary_frame(&mut stdout);
    assert_eq!(encoded["id"], 3);
    assert!(encoded["error"].is_null(), "encode error: {encoded:?}");
    assert_eq!(encoded["result"]["mime"], "image/jpeg");
    assert!(jpeg.starts_with(&[0xFF, 0xD8, 0xFF]));

    send(
        &mut stdin,
        json!({
            "jsonrpc": "2.0",
            "id": 4,
            "method": "slide.render",
            "params": [{ "path": fixture, "slideIndex": 1, "format": "webp" }]
        }),
    );
    let (rendered, webp) = read_binary_frame(&mut stdout);
    assert_eq!(rendered["id"], 4);
    assert_eq!(rendered["result"]["mime"], "image/webp");
    assert!(rendered["result"].get("dataBase64").is_none());
    assert!(webp.len() <= 24 * 1024);
    let image = image::load_from_memory_with_format(&webp, image::ImageFormat::WebP).unwrap();
    assert_eq!((image.width(), image.height()), (384, 216));

    drop(stdin);
    let status = child.wait().unwrap();
    assert!(status.success());
}

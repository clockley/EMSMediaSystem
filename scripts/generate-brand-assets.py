#!/usr/bin/env python3
"""Generate GNOME, Windows NSIS, Windows Store (AppX/MSIX), PWA, and ems.church brand assets.

Usage:
    python3 scripts/generate-brand-assets.py
"""

from __future__ import annotations

import shutil
from pathlib import Path

import cairo
import gi

gi.require_version("Rsvg", "2.0")
from gi.repository import Rsvg  # noqa: E402
from PIL import Image  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent
BRANDING = ROOT / "branding"

MASTER_GNOME = BRANDING / "ems-logo.svg"
MASTER_SYMBOLIC = BRANDING / "ems-logo-symbolic.svg"
MASTER_BADGE_WHITE = BRANDING / "ems-logo-badge-white.svg"
MASTER_TILE = BRANDING / "ems-logo-tile.svg"
MASTER_TILE_LIGHT = BRANDING / "ems-logo-tile-light.svg"
MASTER_LOCKUP = BRANDING / "ems-logo-lockup.svg"
MASTER_WIDE = BRANDING / "ems-logo-wide.svg"
MASTER_OG = BRANDING / "ems-og-card.svg"
MASTER_MASKABLE = BRANDING / "ems-logo-maskable.svg"


def render_svg_to_image(
    svg_path: Path,
    width: int,
    height: int,
    *,
    content_scale: float = 1.0,
    bg_rgba: tuple[int, int, int, int] | None = None,
) -> Image.Image:
    """Render an SVG cleanly at exact pixel dimensions with optional padding & backdrop."""
    handle = Rsvg.Handle.new_from_file(str(svg_path))
    surface = cairo.ImageSurface(cairo.FORMAT_ARGB32, width, height)
    ctx = cairo.Context(surface)

    if bg_rgba is not None:
        r, g, b, a = bg_rgba
        ctx.set_source_rgba(r / 255.0, g / 255.0, b / 255.0, a / 255.0)
        ctx.paint()
    else:
        ctx.set_operator(cairo.OPERATOR_CLEAR)
        ctx.paint()
        ctx.set_operator(cairo.OPERATOR_OVER)

    # Compute centered viewport preserving aspect ratio.
    has_dim, svg_w, svg_h = handle.get_intrinsic_size_in_pixels()
    if not has_dim or svg_w <= 0 or svg_h <= 0:
        dims = handle.get_dimensions()
        svg_w = float(dims.width or width)
        svg_h = float(dims.height or height)

    target_w = width * content_scale
    target_h = height * content_scale
    scale = min(target_w / svg_w, target_h / svg_h)
    draw_w = svg_w * scale
    draw_h = svg_h * scale
    offset_x = (width - draw_w) / 2.0
    offset_y = (height - draw_h) / 2.0

    viewport = Rsvg.Rectangle()
    viewport.x = offset_x
    viewport.y = offset_y
    viewport.width = draw_w
    viewport.height = draw_h

    ok = handle.render_document(ctx, viewport)
    if not ok:
        raise RuntimeError(f"Failed to render SVG: {svg_path}")

    surface.flush()
    buf = surface.get_data()
    # Cairo ARGB32 on little-endian stores bytes as BGRA (premultiplied).
    img = Image.frombytes("RGBA", (width, height), bytes(buf), "raw", "BGRA", 0, 1)
    return _unpremultiply_alpha(img)


def _unpremultiply_alpha(img: Image.Image) -> Image.Image:
    """Convert Cairo premultiplied RGBA pixels to straight RGBA for clean PNG/ICO export."""
    pixels = img.load()
    w, h = img.size
    for y in range(h):
        for x in range(w):
            r, g, b, a = pixels[x, y]
            if 0 < a < 255:
                r = min(255, round(r * 255 / a))
                g = min(255, round(g * 255 / a))
                b = min(255, round(b * 255 / a))
                pixels[x, y] = (r, g, b, a)
            elif a == 0:
                pixels[x, y] = (0, 0, 0, 0)
    return img


def save_png(img: Image.Image, dest: Path) -> None:
    dest.parent.mkdir(parents=True, exist_ok=True)
    img.save(dest, format="PNG", optimize=True)


def save_ico(svg_path: Path, dest: Path, sizes: list[int]) -> None:
    dest.parent.mkdir(parents=True, exist_ok=True)
    frames = [render_svg_to_image(svg_path, s, s) for s in sizes]
    # Pillow writes ICO best when saving the largest frame with append_images for crisp exact layers.
    largest = max(sizes)
    base = frames[sizes.index(largest)]
    base.save(
        dest,
        format="ICO",
        sizes=[(s, s) for s in sizes],
        append_images=[f for s, f in zip(sizes, frames) if s != largest],
    )


def copy_file(src: Path, dest: Path) -> None:
    dest.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy2(src, dest)


def main() -> None:
    # 1. Runtime app icon
    print("Generating runtime app icons (src/)...")
    save_png(render_svg_to_image(MASTER_GNOME, 512, 512), ROOT / "src" / "icon.png")
    copy_file(MASTER_GNOME, ROOT / "src" / "icon.svg")

    # 2. GNOME / Linux hicolor icon set
    print("Generating GNOME / Linux icon set (build/icons/)...")
    linux_sizes = [16, 24, 32, 48, 64, 128, 256, 512, 1024]
    icons_dir = ROOT / "build" / "icons"
    for size in linux_sizes:
        save_png(
            render_svg_to_image(MASTER_GNOME, size, size),
            icons_dir / f"{size}x{size}.png",
        )
    copy_file(MASTER_GNOME, icons_dir / "scalable" / "church.ems.app.svg")
    copy_file(MASTER_SYMBOLIC, icons_dir / "symbolic" / "church.ems.app-symbolic.svg")

    # 3. Windows NSIS & Explorer multi-res ICO
    print("Generating Windows ICO (build/icon.ico)...")
    save_ico(MASTER_TILE, ROOT / "build" / "icon.ico", [16, 24, 32, 48, 64, 128, 256])

    # 4. Windows Store / MSIX assets (qualified names ONLY — never mix unqualified + scale-*)
    print("Generating Windows Store AppX assets (build/appx/)...")
    appx_dir = ROOT / "build" / "appx"
    if appx_dir.exists():
        shutil.rmtree(appx_dir)
    appx_dir.mkdir(parents=True, exist_ok=True)

    store_scales = {100: 50, 125: 63, 150: 75, 200: 100, 400: 200}
    for scale, px in store_scales.items():
        save_png(
            render_svg_to_image(MASTER_TILE, px, px),
            appx_dir / f"StoreLogo.scale-{scale}.png",
        )

    sq44_scales = {100: 44, 125: 55, 150: 66, 200: 88, 400: 176}
    for scale, px in sq44_scales.items():
        save_png(
            render_svg_to_image(MASTER_TILE, px, px),
            appx_dir / f"Square44x44Logo.scale-{scale}.png",
        )

    target_sizes = [16, 24, 32, 48, 256]
    for px in target_sizes:
        save_png(
            render_svg_to_image(MASTER_TILE, px, px),
            appx_dir / f"Square44x44Logo.targetsize-{px}.png",
        )
        save_png(
            render_svg_to_image(MASTER_TILE, px, px),
            appx_dir / f"Square44x44Logo.altform-unplated_targetsize-{px}.png",
        )
        save_png(
            render_svg_to_image(MASTER_TILE_LIGHT, px, px),
            appx_dir / f"Square44x44Logo.altform-lightunplated_targetsize-{px}.png",
        )

    # Tiles use Microsoft safe padding (~62% of tile canvas) for balanced Store/Start presentation
    sq150_scales = {100: 150, 125: 188, 150: 225, 200: 300, 400: 600}
    for scale, px in sq150_scales.items():
        save_png(
            render_svg_to_image(MASTER_TILE, px, px, content_scale=0.62),
            appx_dir / f"Square150x150Logo.scale-{scale}.png",
        )

    small_tile_scales = {100: 71, 125: 89, 150: 107, 200: 142, 400: 284}
    for scale, px in small_tile_scales.items():
        save_png(
            render_svg_to_image(MASTER_TILE, px, px, content_scale=0.62),
            appx_dir / f"SmallTile.scale-{scale}.png",
        )

    large_tile_scales = {100: 310, 125: 388, 150: 465, 200: 620, 400: 1240}
    for scale, px in large_tile_scales.items():
        save_png(
            render_svg_to_image(MASTER_TILE, px, px, content_scale=0.60),
            appx_dir / f"LargeTile.scale-{scale}.png",
        )

    wide_scales = {
        100: (310, 150),
        125: (388, 188),
        150: (465, 225),
        200: (620, 300),
        400: (1240, 600),
    }
    for scale, (w, h) in wide_scales.items():
        save_png(
            render_svg_to_image(MASTER_WIDE, w, h),
            appx_dir / f"Wide310x150Logo.scale-{scale}.png",
        )

    splash_scales = {
        100: (620, 300),
        125: (775, 375),
        150: (930, 450),
        200: (1240, 600),
    }
    for scale, (w, h) in splash_scales.items():
        save_png(
            render_svg_to_image(MASTER_WIDE, w, h),
            appx_dir / f"SplashScreen.scale-{scale}.png",
        )

    badge_scales = {100: 24, 125: 30, 150: 36, 200: 48, 400: 96}
    for scale, px in badge_scales.items():
        save_png(
            render_svg_to_image(MASTER_BADGE_WHITE, px, px, content_scale=0.88),
            appx_dir / f"BadgeLogo.scale-{scale}.png",
        )

    # Partner Center listing graphics
    print("Generating Microsoft Store listing assets (branding/store/)...")
    store_dir = BRANDING / "store"
    save_png(
        render_svg_to_image(MASTER_MASKABLE, 300, 300),
        store_dir / "ms-store-300x300.png",
    )
    save_png(
        render_svg_to_image(MASTER_MASKABLE, 1080, 1080),
        store_dir / "ms-store-1080x1080.png",
    )

    # 5. Mobile Remote PWA icons
    print("Generating Mobile Remote PWA icons (cloud/remote-pwa/public/)...")
    pwa_dir = ROOT / "cloud" / "remote-pwa" / "public"
    copy_file(MASTER_MASKABLE, pwa_dir / "icon.svg")
    for px in (180, 192, 512):
        save_png(
            render_svg_to_image(MASTER_MASKABLE, px, px),
            pwa_dir / f"icon-{px}.png",
        )

    # 6. Unified ems.church site icons & OpenGraph card
    print("Generating ems.church site assets (cloud/site/public/)...")
    site_dir = ROOT / "cloud" / "site" / "public"
    copy_file(MASTER_GNOME, site_dir / "favicon.svg")
    save_ico(MASTER_TILE, site_dir / "favicon.ico", [16, 32, 48])
    save_png(
        render_svg_to_image(MASTER_MASKABLE, 180, 180),
        site_dir / "apple-touch-icon.png",
    )
    save_png(
        render_svg_to_image(MASTER_MASKABLE, 192, 192),
        site_dir / "icon-192.png",
    )
    save_png(
        render_svg_to_image(MASTER_MASKABLE, 512, 512),
        site_dir / "icon-512.png",
    )
    save_png(
        render_svg_to_image(MASTER_OG, 1200, 630),
        site_dir / "og-image.png",
    )
    copy_file(MASTER_GNOME, site_dir / "assets" / "ems-logo.svg")
    copy_file(MASTER_SYMBOLIC, site_dir / "assets" / "ems-logo-symbolic.svg")
    copy_file(MASTER_LOCKUP, site_dir / "assets" / "ems-logo-lockup.svg")

    print("Done generating all brand assets.")


if __name__ == "__main__":
    main()

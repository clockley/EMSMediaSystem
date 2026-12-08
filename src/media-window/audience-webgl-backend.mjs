// Shared WebGL shader programs and render backend for both the OffscreenCanvas
// compositor worker and the main-thread fallback.

// Element textures are y-down (row 0 is the element's top edge), so
// intermediate passes map uv straight from clip space and only the present
// pass flips for the y-up drawing buffer.
const glVertexShader = `
attribute vec2 position;
uniform float flipY;
varying vec2 uv;
void main() {
  uv = position * 0.5 + 0.5;
  if (flipY > 0.5) { uv.y = 1.0 - uv.y; }
  gl_Position = vec4(position, 0.0, 1.0);
}`;

const glBlendShader = `
precision mediump float;
uniform sampler2D background;
uniform sampler2D foreground;
uniform sampler2D hold;
uniform sampler2D outgoing;
uniform sampler2D outgoingBackground;
uniform float incomingWeight;
uniform float outgoingWeight;
uniform float bgProgress;
uniform float effect;
uniform highp float dissolveOriginY;
uniform float lockBackground;
uniform bool sharedBackground;
uniform bool showHold;
uniform float aspect;
varying vec2 uv;
vec4 premultiply(vec4 c) { return vec4(c.rgb * c.a, c.a); }
vec4 over(vec4 front, vec4 back) { return front + (1.0 - front.a) * back; }
// Directional motion blur along X. Five taps cover the streak in this same pass;
// a shared background is composited once so it stays sharp and unsampled.
vec4 sampleMotion(highp vec2 coord, bool outgoingPlane, bool foregroundOnly) {
  if (outgoingPlane) {
    vec4 old = texture2D(outgoing, coord);
    if (foregroundOnly || lockBackground != 1.0) return old;
    return over(old, texture2D(outgoingBackground, coord));
  }
  vec4 fg = premultiply(texture2D(foreground, coord));
  if (foregroundOnly) return fg;
  vec4 frame = over(fg, premultiply(texture2D(background, coord)));
  if (showHold && lockBackground != 1.0) frame = over(premultiply(texture2D(hold, coord)), frame);
  return frame;
}
vec2 shardJitter(vec2 id) {
  vec3 p = fract(vec3(id.xyx) * vec3(0.1031, 0.11369, 0.13787));
  p += dot(p, p.yzx + 19.19);
  return fract((p.xx + p.yz) * p.zy);
}
// One 3x3 search places every pixel on a moving, tilted shard. xy is the
// outgoing sample, z is coverage, w is the glass shade. Gaps are the miss.
vec4 shatterHit(highp vec2 point, float flight, float shrink, float aspectRatio) {
  highp float cellSize = 0.15;
  highp vec2 scaled = vec2(point.x * aspectRatio, point.y);
  highp vec2 cell = floor(scaled / cellSize);
  highp float bestD = 1000.0;
  highp float secondD = 1000.0;
  highp vec2 bestFeature = scaled;
  highp vec2 bestMoved = scaled;
  float bestRoll = 0.0;
  float bestPitch = 0.0;
  float bestYaw = 0.0;
  for (int y = -1; y <= 1; y++) {
    for (int x = -1; x <= 1; x++) {
      highp vec2 id = cell + vec2(float(x), float(y));
      vec2 jitter = shardJitter(id);
      vec2 spin = shardJitter(id + vec2(8.2, 2.6));
      float delay = jitter.x * 0.28;
      float shardFlight = clamp((flight - delay) / (1.0 - delay), 0.0, 1.0);
      highp vec2 feature = (id + 0.08 + 0.84 * jitter) * cellSize;
      highp vec2 slide = (spin - 0.5) * cellSize * 0.72 * shardFlight;
      slide.y -= cellSize * 0.38 * shardFlight;
      float roll = (jitter.y - 0.5) * 1.7 * shardFlight;
      float pitch = (spin.y - 0.5) * 1.15 * shardFlight;
      float yaw = (spin.x - 0.5) * 1.05 * shardFlight;
      highp vec2 moved = feature + slide;
      highp vec2 delta = scaled - moved;
      float dist = dot(delta, delta);
      if (dist < bestD) {
        secondD = bestD;
        bestD = dist;
        bestFeature = feature;
        bestMoved = moved;
        bestRoll = roll;
        bestPitch = pitch;
        bestYaw = yaw;
      } else if (dist < secondD) {
        secondD = dist;
      }
    }
  }
  float tilt = max(0.5, cos(bestPitch) * cos(bestYaw));
  float limit = secondD * shrink * shrink * tilt;
  highp vec2 delta = scaled - bestMoved;
  float sr = sin(bestRoll);
  float cr = cos(bestRoll);
  delta = vec2(cr * delta.x + sr * delta.y, -sr * delta.x + cr * delta.y);
  delta.x /= max(0.5, cos(bestYaw));
  delta.y /= max(0.5, cos(bestPitch));
  highp vec2 rest = bestFeature + delta;
  float shade = 0.84 + 0.16 * tilt;
  float edge = smoothstep(0.8, 1.0, sqrt(bestD / max(limit, 0.0001)));
  float glass = min(1.16, shade + edge * 0.14);
  float hit = bestD <= limit ? 1.0 : 0.0;
  return vec4(rest.x / max(aspectRatio, 0.001), rest.y, hit, glass);
}
// Analytical slope of three traveling waves. One offset warps every plane,
// so a live video background ripples in this same pass.
highp vec2 rippleOffset(highp vec2 point, float progress, float aspectRatio) {
  highp vec2 p = vec2(point.x * aspectRatio, point.y);
  float phase = progress * 26.0;
  float w1 = p.x * 17.0 + p.y * 6.5 + phase;
  float w2 = p.x * -5.5 + p.y * 19.0 - phase * 1.37;
  float w3 = p.x * 10.0 - p.y * 8.0 + phase * 0.71;
  float c1 = cos(w1);
  float c2 = cos(w2);
  float c3 = cos(w3);
  highp vec2 grad = vec2(17.0, 6.5) * (c1 * 0.52) + vec2(-5.5, 19.0) * (c2 * 0.31) + vec2(10.0, -8.0) * (c3 * 0.17);
  float envelope = sin(progress * 3.14159265);
  highp vec2 delta = grad * (envelope * 0.00215);
  delta.x /= max(aspectRatio, 0.001);
  return delta;
}
float luminanceReveal(vec3 outgoingColor, float progress) {
  float luma = dot(outgoingColor, vec3(0.2126, 0.7152, 0.0722));
  // Highlights clear first. A diagonal sweep carries the reveal across flat colors.
  float threshold = mix(1.0 - luma, dot(uv, vec2(0.75, 0.25)), 0.32);
  return smoothstep(threshold - 0.12, threshold + 0.12, progress * 1.25 - 0.125);
}
void main() {
  float incoming = clamp(incomingWeight, 0.0, 1.0);
  float outgoingW = outgoingWeight;
  float bgMix = bgProgress;
  float remainder = 1.0 - incoming;
  vec2 dest = uv;
  vec2 oldUv = uv;
  bool isPush = effect == 1.0 || effect == 2.0 || effect == 4.0 || effect == 5.0;
  if (effect == 13.0) {
    float overlap = clamp(min(incoming, max(outgoingW, 0.0)) * 2.0, 0.0, 1.0);
    bool foregroundOnly = lockBackground == 1.0 && sharedBackground;
    vec4 oldColor;
    vec4 newColor;
    if (overlap > 0.03) {
      highp float span = overlap * 0.022;
      highp vec2 along = vec2(span, 0.0);
      highp vec2 mid = along * 0.5;
      oldColor = sampleMotion(uv, true, foregroundOnly) * 0.40;
      newColor = sampleMotion(uv, false, foregroundOnly) * 0.40;
      oldColor += (sampleMotion(uv + mid, true, foregroundOnly) + sampleMotion(uv - mid, true, foregroundOnly)) * 0.22;
      newColor += (sampleMotion(uv + mid, false, foregroundOnly) + sampleMotion(uv - mid, false, foregroundOnly)) * 0.22;
      oldColor += (sampleMotion(uv + along, true, foregroundOnly) + sampleMotion(uv - along, true, foregroundOnly)) * 0.08;
      newColor += (sampleMotion(uv + along, false, foregroundOnly) + sampleMotion(uv - along, false, foregroundOnly)) * 0.08;
    } else {
      oldColor = sampleMotion(uv, true, foregroundOnly);
      newColor = sampleMotion(uv, false, foregroundOnly);
    }
    vec4 blended = clamp(oldColor * outgoingW + newColor * incoming, 0.0, 1.0);
    if (foregroundOnly) blended = over(blended, premultiply(texture2D(background, uv)));
    if (lockBackground == 1.0 && showHold) blended = over(premultiply(texture2D(hold, uv)), blended);
    gl_FragColor = blended;
    return;
  }
  if (effect == 14.0) {
    bool foregroundOnly = lockBackground == 1.0 && sharedBackground;
    vec4 color;
    if (incoming <= 0.04) {
      color = sampleMotion(uv, true, foregroundOnly);
    } else if (incoming >= 0.96) {
      color = sampleMotion(uv, false, foregroundOnly);
    } else {
      float flight = smoothstep(0.04, 1.0, incoming);
      float shrink = 1.0 - smoothstep(0.12, 0.96, incoming);
      vec4 mapped = shatterHit(uv, flight, shrink, max(aspect, 0.001));
      vec4 shard = sampleMotion(mapped.xy, true, foregroundOnly);
      vec4 revealed = sampleMotion(uv, false, foregroundOnly);
      shard.rgb = min(shard.rgb * mapped.w, vec3(shard.a));
      color = mapped.z > 0.5 ? shard : revealed;
    }
    if (foregroundOnly) color = over(color, premultiply(texture2D(background, uv)));
    if (lockBackground == 1.0 && showHold) color = over(premultiply(texture2D(hold, uv)), color);
    gl_FragColor = color;
    return;
  }
  if (effect == 15.0) {
    bool foregroundOnly = lockBackground == 1.0 && sharedBackground;
    float envelope = sin(incoming * 3.14159265);
    highp vec2 warped = uv;
    vec4 oldColor;
    vec4 newColor;
    vec4 color;
    if (envelope > 0.02) warped += rippleOffset(uv, incoming, max(aspect, 0.001));
    oldColor = sampleMotion(warped, true, foregroundOnly);
    newColor = sampleMotion(warped, false, foregroundOnly);
    color = clamp(oldColor * outgoingW + newColor * incoming, 0.0, 1.0);
    if (foregroundOnly) color = over(color, premultiply(texture2D(background, warped)));
    if (lockBackground == 1.0 && showHold) color = over(premultiply(texture2D(hold, uv)), color);
    gl_FragColor = color;
    return;
  }
  if (isPush) {
    bool pushIncoming = false;
    if (effect == 1.0) {
      dest.x = uv.x - remainder;
      oldUv.x = uv.x + incoming;
      pushIncoming = uv.x >= remainder;
    } else if (effect == 2.0) {
      dest.x = uv.x + remainder;
      oldUv.x = uv.x - incoming;
      pushIncoming = incoming >= 1.0 || uv.x < incoming;
    } else if (effect == 4.0) {
      dest.y = uv.y - remainder;
      oldUv.y = uv.y + incoming;
      pushIncoming = uv.y >= remainder;
    } else {
      dest.y = uv.y + remainder;
      oldUv.y = uv.y - incoming;
      pushIncoming = incoming >= 1.0 || uv.y < incoming;
    }
    incoming = pushIncoming ? 1.0 : 0.0;
    outgoingW = 1.0 - incoming;
  }
  if (effect == 3.0) { dest = (uv - 0.5) / (1.0 - 0.035 * remainder) + 0.5; }
  if (effect >= 6.0 && effect <= 9.0) {
    float edge = effect == 6.0 ? 1.0 - uv.x
      : effect == 7.0 ? uv.x
      : effect == 8.0 ? 1.0 - uv.y
      : uv.y;
    float feather = 0.02;
    float wipe = smoothstep(edge - feather, edge + feather, incoming * (1.0 + 2.0 * feather) - feather);
    incoming = wipe;
    outgoingW = 1.0 - wipe;
    if (bgMix < 1.0) { bgMix = wipe; }
  } else if (effect == 10.0) {
    if (incoming < 0.5) {
      outgoingW = 1.0 - incoming * 2.0;
      incoming = 0.0;
    } else {
      outgoingW = 0.0;
      incoming = (incoming - 0.5) * 2.0;
    }
  } else if (effect == 11.0) {
    // The same slide pixel must keep its threshold when an interrupted
    // transition is redrawn into a vertically inverted capture target.
    highp vec2 pixel = floor(vec2(gl_FragCoord.x, abs(dissolveOriginY - gl_FragCoord.y)));
    float noise = fract(sin(dot(pixel, vec2(12.9898, 78.233))) * 43758.5453);
    incoming = incoming > noise ? 1.0 : 0.0;
    outgoingW = 1.0 - incoming;
    if (bgMix < 1.0) { bgMix = incoming; }
  }
  bool inside = dest.x >= 0.0 && dest.y >= 0.0 && dest.x <= 1.0 && dest.y <= 1.0;
  bool oldInside = oldUv.x >= 0.0 && oldUv.y >= 0.0 && oldUv.x <= 1.0 && oldUv.y <= 1.0;
  vec4 fg = inside ? premultiply(texture2D(foreground, dest)) : vec4(0.0);
  vec4 old = oldInside ? texture2D(outgoing, oldUv) : vec4(0.0);
  if (lockBackground == 1.0) {
    vec4 curBg = premultiply(texture2D(background, uv));
    vec4 hlUv = showHold ? premultiply(texture2D(hold, uv)) : vec4(0.0);
    if (effect == 12.0) {
      vec4 oldBg = sharedBackground ? curBg : texture2D(outgoingBackground, uv);
      vec4 oldFrame = over(old, oldBg);
      float reveal = luminanceReveal(sharedBackground ? old.rgb : oldFrame.rgb, incoming);
      gl_FragColor = over(hlUv, mix(oldFrame, over(fg, curBg), reveal));
      return;
    }
    vec4 bgBlend = curBg;
    if (bgMix < 1.0) {
      vec4 oldBg = texture2D(outgoingBackground, uv);
      bgBlend = effect == 10.0
        ? (bgMix < 0.5
          ? mix(oldBg, vec4(0.0, 0.0, 0.0, 1.0), bgMix * 2.0)
          : mix(vec4(0.0, 0.0, 0.0, 1.0), curBg, (bgMix - 0.5) * 2.0))
        : mix(oldBg, curBg, bgMix);
    }
    vec4 fgBlend = clamp(old * outgoingW + fg * incoming, 0.0, 1.0);
    gl_FragColor = over(hlUv, over(fgBlend, bgBlend));
  } else {
    vec4 bg = inside ? premultiply(texture2D(background, dest)) : vec4(0.0);
    vec4 hl = showHold && inside ? premultiply(texture2D(hold, dest)) : vec4(0.0);
    vec4 incomingFrame = over(hl, over(fg, bg));
    if (effect == 12.0) {
      incoming = luminanceReveal(old.rgb, incoming);
      outgoingW = 1.0 - incoming;
    }
    vec4 blended = clamp(old * outgoingW + incomingFrame * incoming, 0.0, 1.0);
    gl_FragColor = effect == 10.0 ? over(blended, vec4(0.0, 0.0, 0.0, 1.0)) : blended;
  }
}`;

// Between EMS takes, authored slide animations only need the three live planes.
const glLiveShader = `
precision mediump float;
uniform sampler2D background;
uniform sampler2D foreground;
uniform sampler2D hold;
uniform bool showHold;
varying vec2 uv;
vec4 samplePlane(sampler2D plane) {
  vec4 c = texture2D(plane, uv);
  return vec4(c.rgb * c.a, c.a);
}
void main() {
  vec4 fg = samplePlane(foreground);
  vec4 color = fg + (1.0 - fg.a) * samplePlane(background);
  if (showHold) {
    vec4 hl = samplePlane(hold);
    color = hl + (1.0 - hl.a) * color;
  }
  gl_FragColor = color;
}`;

// Copies a texture; outgoing foreground/background captures premultiply
// straight-alpha uploads, while the present pass copies the already
// premultiplied program picture to the backbuffer.
const glCopyShader = `
precision mediump float;
uniform sampler2D source;
uniform float premultiplySource;
varying vec2 uv;
void main() {
  vec4 c = texture2D(source, uv);
  gl_FragColor = premultiplySource > 0.5 ? vec4(c.rgb * c.a, c.a) : c;
}`;

export const AUDIENCE_TRANSITION_EFFECT_INDEX = Object.freeze({
  fade: 0,
  "slide-left": 1,
  "slide-right": 2,
  zoom: 3,
  "slide-up": 4,
  "slide-down": 5,
  "wipe-left": 6,
  "wipe-right": 7,
  "wipe-up": 8,
  "wipe-down": 9,
  "fade-through-black": 10,
  dissolve: 11,
  "luminance-dissolve": 12,
  "motion-blur": 13,
  "glass-shatter": 14,
  "water-ripple": 15,
});

export function isEmptyHoldLayer(layer) {
  return Boolean(layer && layer.childElementCount === 1 && layer.firstElementChild?.hidden);
}

export function createWebGLBackend(canvas) {
  const attributes = { alpha: true, premultipliedAlpha: true, antialias: false, depth: false, stencil: false };
  const gl = canvas.getContext("webgl2", attributes) || canvas.getContext("webgl", attributes);
  if (!gl || typeof gl.texElementSubImage2D !== "function") throw new Error("WebGL element textures are unavailable");
  function compile(type, source) {
    const compiled = gl.createShader(type);
    gl.shaderSource(compiled, source);
    gl.compileShader(compiled);
    if (!gl.getShaderParameter(compiled, gl.COMPILE_STATUS)) {
      throw new Error(`Shader compile failed: ${gl.getShaderInfoLog(compiled)}`);
    }
    return compiled;
  }
  function link(fragmentSource, samplers, uniforms = []) {
    const program = gl.createProgram();
    gl.attachShader(program, compile(gl.VERTEX_SHADER, glVertexShader));
    gl.attachShader(program, compile(gl.FRAGMENT_SHADER, fragmentSource));
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      throw new Error(`Program link failed: ${gl.getProgramInfoLog(program)}`);
    }
    const locations = { program, position: gl.getAttribLocation(program, "position"), flipY: gl.getUniformLocation(program, "flipY") };
    gl.useProgram(program);
    samplers.forEach((name, unit) => gl.uniform1i(gl.getUniformLocation(program, name), unit));
    for (const name of uniforms) locations[name] = gl.getUniformLocation(program, name);
    return locations;
  }
  const blend = link(glBlendShader, [
    "background", "foreground", "hold", "outgoing", "outgoingBackground",
  ], [
    "incomingWeight", "outgoingWeight", "bgProgress", "effect", "dissolveOriginY", "lockBackground", "showHold", "sharedBackground", "aspect",
  ]);
  const live = link(glLiveShader, ["background", "foreground", "hold"], ["showHold"]);
  const copy = link(glCopyShader, ["source"], ["premultiplySource"]);
  const vertices = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, vertices);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
  for (const position of new Set([blend.position, live.position, copy.position])) {
    gl.enableVertexAttribArray(position);
    gl.vertexAttribPointer(position, 2, gl.FLOAT, false, 0, 0);
  }
  gl.disable(gl.BLEND);
  let textures = null;
  let framebuffers = null;
  let needsBlendSnapshot = false;
  let frozenBlend = false;
  let showHold = false;
  function beginPass(program, framebuffer, flipY) {
    gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
    gl.useProgram(program.program);
    gl.uniform1f(program.flipY, flipY);
  }
  function bindTexture(unit, texture) {
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(gl.TEXTURE_2D, texture);
  }
  function drawPass() {
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }
  function drawLive(framebuffer, flipY) {
    beginPass(live, framebuffer, flipY);
    bindTexture(0, textures.background);
    bindTexture(1, textures.foreground);
    gl.uniform1i(live.showHold, Number(showHold));
    if (showHold) bindTexture(2, textures.hold);
    drawPass();
  }
  return {
    gl,
    get showHold() {
      return showHold;
    },
    renderLive() {
      needsBlendSnapshot = false;
      drawLive(null, 1);
    },
    resize(width, height) {
      gl.viewport(0, 0, width, height);
      for (const texture of Object.values(textures ?? {})) gl.deleteTexture(texture);
      for (const framebuffer of Object.values(framebuffers ?? {})) gl.deleteFramebuffer(framebuffer);
      const allocate = () => {
        const texture = gl.createTexture();
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, texture);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
        return texture;
      };
      const target = texture => {
        const framebuffer = gl.createFramebuffer();
        gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
        if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
          throw new Error("Transition framebuffer is incomplete");
        }
        return framebuffer;
      };
      textures = {
        background: allocate(),
        foreground: allocate(),
        hold: allocate(),
        outgoing: allocate(),
        outgoingBackground: allocate(),
        displayed: allocate(),
      };
      // Fresh RGBA textures contain transparent black, including the hold plane.
      showHold = false;
      framebuffers = {
        outgoing: target(textures.outgoing),
        outgoingBackground: target(textures.outgoingBackground),
        displayed: target(textures.displayed),
      };
    },
    uploadLayer(layer, name) {
      const emptyHold = name === "hold" && isEmptyHoldLayer(layer);
      if (emptyHold && !showHold) return false;
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, textures[name]);
      gl.texElementSubImage2D(gl.TEXTURE_2D, 0, 0, 0, layer);
      // Capture the visibility of the uploaded hold, including when freezing
      // an outgoing picture after the DOM has already changed.
      if (name === "hold") showHold = !emptyHold;
      return true;
    },
    uploadSnapshot(snapshot, name, emptyHold = false) {
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, textures[name]);
      gl.texElementSubImage2D(gl.TEXTURE_2D, 0, 0, 0, snapshot);
      if (name === "hold") showHold = !emptyHold;
      return true;
    },
    uploadBitmap(bitmap, name = "foreground", emptyHold = false) {
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, textures[name]);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, bitmap);
      if (name === "hold") showHold = !emptyHold;
    },
    uploadForeground(bitmap) {
      this.uploadBitmap(bitmap, "foreground");
    },
    captureOutgoing(lock, fromLivePlanes, sharedLiveBackground) {
      if (!fromLivePlanes && frozenBlend) return;
      if (needsBlendSnapshot) {
        // The blend uniforms and bound textures still describe the last draw.
        // Freeze it before a new take can replace any of its sources.
        beginPass(blend, framebuffers.displayed, 0);
        gl.uniform1f(blend.dissolveOriginY, 0);
        drawPass();
        needsBlendSnapshot = false;
      }
      if (!lock && fromLivePlanes) {
        // The uploaded textures still contain the last presented live picture.
        drawLive(framebuffers.outgoing, 0);
        return;
      }
      if (!lock) {
        // The snapshot is already premultiplied. Rotate its render target into
        // the outgoing slot so an interrupted take needs no full-frame copy.
        [textures.outgoing, textures.displayed] = [textures.displayed, textures.outgoing];
        [framebuffers.outgoing, framebuffers.displayed] = [framebuffers.displayed, framebuffers.outgoing];
        frozenBlend = true;
        return;
      }
      beginPass(copy, framebuffers.outgoing, 0);
      bindTexture(0, textures.foreground);
      gl.uniform1f(copy.premultiplySource, 1);
      drawPass();
      if (!sharedLiveBackground) {
        beginPass(copy, framebuffers.outgoingBackground, 0);
        bindTexture(0, textures.background);
        gl.uniform1f(copy.premultiplySource, 1);
        drawPass();
      }
    },
    confirm() {
      gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4));
      const error = gl.getError();
      if (error || gl.isContextLost()) {
        throw new Error(`WebGL transition rendering failed: 0x${error.toString(16)}`);
      }
    },
    render(incomingWeight, outgoingWeight, bgProgress, effect, lock, sharedBackground) {
      beginPass(blend, null, 1);
      if (effect === AUDIENCE_TRANSITION_EFFECT_INDEX.dissolve) gl.uniform1f(blend.dissolveOriginY, canvas.height);
      bindTexture(0, textures.background);
      bindTexture(1, textures.foreground);
      gl.uniform1i(blend.showHold, Number(showHold));
      if (showHold) bindTexture(2, textures.hold);
      bindTexture(3, textures.outgoing);
      bindTexture(4, textures.outgoingBackground);
      gl.uniform1f(blend.incomingWeight, incomingWeight);
      gl.uniform1f(blend.outgoingWeight, outgoingWeight);
      gl.uniform1f(blend.bgProgress, bgProgress);
      gl.uniform1f(blend.effect, effect);
      gl.uniform1f(blend.aspect, canvas.width / Math.max(1, canvas.height));
      gl.uniform1f(blend.lockBackground, Number(lock));
      gl.uniform1i(blend.sharedBackground, Number(sharedBackground));
      drawPass();
      frozenBlend = false;
      needsBlendSnapshot = true;
    },
  };
}

/*! WebVM. The packages bundled here and their licences: third-party-licenses.txt */
var g=80,k=112,B=256,S=16,U=256;var j=4,Q=8,I=15;function X(e){let t=e[0],r=e[1],s=e[9],i=(t&8198)!==0||(t>>>19&1&e[13]>>>17)!==0,u=(s&6565888)===2363392;return(i?1:0)|(e[3]&1?2:0)|(r>>>27&1&&!u?4:0)}var O=4294967295;function Z(e){let t=e[13];return(1<<(t&15)|1<<(t>>>8&15)+16)>>>0}function J(e,t=O){return{F_RARE:e&1?1:0,F_FOG:e&2?1:0,F_TMU1:e&4?1:0,F_SPAN_LOD:e&8?1:0,F_FMT0:t&65535,F_FMT1:t>>>16}}var ee=`
const MASK: u32 = 0xffffffu;
// the features this pipeline keeps (FEATURE_* above); each false one is used by no triangle of its batches
override F_RARE: bool = true;
override F_FOG: bool = true;
override F_TMU1: bool = true;
override F_SPAN_LOD: bool = true;
// the texture formats TMU0's and TMU1's texels of this pipeline's batches have, a bit each (FORMATS_ALL above)
override F_FMT0: u32 = 0xffffu;
override F_FMT1: u32 = 0xffffu;
const TRI_WORDS: u32 = 80u;
const STATE_WORDS: u32 = 112u;
const TABLE_SLOTS: u32 = 256u;

struct Batch {
  tri_base: u32, bin_base: u32, bins_w: u32, bins_h: u32,
  origin_x: i32, origin_y: i32, flip: u32, y_origin: i32,
  draw_offset: u32, aux_offset: u32, row_width: u32, aux_row_width: u32,
  col_tiled: u32, aux_tiled: u32, pad0: u32, pad1: u32,
};

@group(0) @binding(0) var<storage, read_write> vram: array<u32>;
@group(0) @binding(1) var<storage, read> tris: array<u32>;
@group(0) @binding(2) var<storage, read> states: array<u32>;
@group(0) @binding(3) var<storage, read> tables: array<u32>;
@group(0) @binding(4) var<storage, read> bins: array<u32>;
@group(0) @binding(5) var<uniform> batch: Batch;
@group(0) @binding(6) var<storage, read> consts: array<u32>;   // 0-256: log2(1 + i / 256) as f32; 257-512: logtable

// ---- integers ----------------------------------------------------------------------------------------------------

fn clamp8(x: i32) -> i32 { return clamp(x, 0, 255); }
fn clamp16(x: i32) -> i32 { return clamp(x, 0, 65535); }

fn add64(a: vec2u, b: vec2u) -> vec2u {
  let lo = a.x + b.x;
  return vec2u(lo, a.y + b.y + select(0u, 1u, lo < a.x));
}
fn sub64(a: vec2u, b: vec2u) -> vec2u {
  return vec2u(a.x - b.x, a.y - b.y - select(0u, 1u, a.x < b.x));
}
// the full 64-bit product of two u32
fn mulw(a: u32, b: u32) -> vec2u {
  let a0 = a & 0xffffu; let a1 = a >> 16u; let b0 = b & 0xffffu; let b1 = b >> 16u;
  let p00 = a0 * b0; let p01 = a0 * b1; let p10 = a1 * b0; let p11 = a1 * b1;
  let mid = (p00 >> 16u) + (p01 & 0xffffu) + (p10 & 0xffffu);
  return vec2u((p00 & 0xffffu) | (mid << 16u), p11 + (p01 >> 16u) + (p10 >> 16u) + (mid >> 16u));
}
// the low 64 bits of a product, the same for signed and unsigned operands (C's wrapping s64 multiply)
fn mul64(a: vec2u, b: vec2u) -> vec2u {
  let p = mulw(a.x, b.x);
  return vec2u(p.x, p.y + a.x * b.y + a.y * b.x);
}
fn s64(n: i32) -> vec2u { return vec2u(bitcast<u32>(n), select(0u, 0xffffffffu, n < 0)); }
fn mul64i(a: vec2u, n: i32) -> vec2u { return mul64(a, s64(n)); }
// arithmetic shift right by s (0-63)
fn sar64(a: vec2u, s: u32) -> vec2u {
  if (s == 0u) { return a; }
  let hi = bitcast<i32>(a.y);
  if (s >= 32u) { return vec2u(bitcast<u32>(hi >> min(s - 32u, 31u)), bitcast<u32>(hi >> 31u)); }
  return vec2u((a.x >> s) | (a.y << (32u - s)), bitcast<u32>(hi >> s));
}
fn shr64(a: vec2u, s: u32) -> vec2u {
  if (s == 0u) { return a; }
  if (s >= 32u) { return vec2u(a.y >> min(s - 32u, 31u), 0u); }
  return vec2u((a.x >> s) | (a.y << (32u - s)), a.y >> s);
}
fn ge64u(a: vec2u, b: vec2u) -> bool { return a.y > b.y || (a.y == b.y && a.x >= b.x); }
fn le0_64(a: vec2u) -> bool { return bitcast<i32>(a.y) < 0 || (a.x | a.y) == 0u; }
fn msb64(a: vec2u) -> i32 {
  if (a.y != 0u) { return 32 + i32(firstLeadingBit(a.y)); }
  if (a.x != 0u) { return i32(firstLeadingBit(a.x)); }
  return -1;
}
fn f32_64(a: vec2u) -> f32 { return f32(bitcast<i32>(a.y)) * 4294967296.0 + f32(a.x); }
fn at64(i: u32) -> vec2u { return vec2u(tris[i], tris[i + 1u]); }

// (1 << 48) / d with d the 64 bits as unsigned (C: (s64)((1ULL << 48) / w)); 0 for d 0 or above 2^48. An estimate in
// f32; below d = 2^25, where the quotient passes 2^23, two steps that add the remainder's quotient (each leaves at most
// 2^-23 of the error before it); then the exact floor by the remainder's sign, the remainder computed once and moved by
// d with each step of q: the same quotient as a long division, in two to four products instead of 49 steps.
// VERIFIED: tools/testing/voodoo3_gpu_parity.mjs, 65536 values equal C's quotient (2026-11-29, after the change).
fn recip48(d: vec2u) -> vec2u {
  if ((d.x | d.y) == 0u || d.y > 0x10000u || (d.y == 0x10000u && d.x != 0u)) { return vec2u(0u, 0u); }
  let one = vec2u(0u, 0x10000u);
  let df = f32(d.y) * 4294967296.0 + f32(d.x);
  let qf = 281474976710656.0 / df;
  let hi = floor(qf / 4294967296.0);
  var q = vec2u(u32(qf - hi * 4294967296.0), u32(hi));
  // below 2^25 the quotient (above 2^23) needs the refinement; above it the estimate is within 2 of the quotient
  if (d.y == 0u && d.x < 0x2000000u) {
    for (var step = 0; step < 2; step = step + 1) {
      let r = sub64(one, mul64(q, d));
      q = add64(q, s64(i32(trunc(f32_64(r) / df))));
    }
  }
  // the remainder once, then each step moves q by one and the remainder by d, as a new product would
  var r = sub64(one, mul64(q, d));
  for (var step = 0; step < 4; step = step + 1) {
    if (bitcast<i32>(r.y) < 0) { q = sub64(q, vec2u(1u, 0u)); r = add64(r, d); }
    else if (ge64u(r, d)) { q = add64(q, vec2u(1u, 0u)); r = sub64(r, d); }
    else { break; }
  }
  return q;
}

// log2 of val in 8.8 (v3d_fastlog)
fn fastlog(val: vec2u) -> i32 {
  if ((val.x | val.y) == 0u || (val.y & 0x80000000u) != 0u) { return bitcast<i32>(0x80000000u); }
  let e = msb64(val);
  var frac: u32;
  if (e >= 8) { frac = shr64(val, u32(e - 8)).x & 0xffu; } else { frac = (val.x << u32(8 - e)) & 0xffu; }
  return (e << 8u) | i32(consts[257u + frac]);
}

// log2 of a positive f32 by the table (v3d_fast_log2, here on f32's 23-bit mantissa)
fn fast_log2(v: f32) -> f32 {
  let bits = bitcast<u32>(v);
  let e = i32((bits >> 23u) & 0xffu) - 127;
  let index = (bits >> 15u) & 0xffu;
  let fraction = f32(bits & 0x7fffu) / 32768.0;
  let a = bitcast<f32>(consts[index]);
  let b = bitcast<f32>(consts[index + 1u]);
  return f32(e) + a + (b - a) * fraction;
}

fn lod_from_gradients(dsdx: f32, dtdx: f32, dsdy: f32, dtdy: f32) -> i32 {
  let gx = dsdx * dsdx + dtdx * dtdx;
  let gy = dsdy * dsdy + dtdy * dtdy;
  let g = select(gy, gx, gx > gy);
  if (g <= 0.0) { return -(64 << 8u); }
  return i32(fast_log2(g) / 2.0 * 256.0);
}

// ---- display memory ----------------------------------------------------------------------------------------------

fn rd8(a: u32) -> u32 { let b = a & MASK; return (vram[b >> 2u] >> ((b & 3u) * 8u)) & 0xffu; }
fn rd16(a: u32) -> u32 {
  let b = a & MASK;
  if ((b & 1u) == 0u) { return (vram[b >> 2u] >> ((b & 2u) * 8u)) & 0xffffu; }
  return rd8(b) | (rd8(b + 1u) << 8u);
}

// v3d_row: the byte address of row y of a buffer at base with stride, linear or tiled
fn row_addr(base: u32, y: i32, stride: u32, tiled: u32) -> u32 {
  var off: u32;
  if (tiled != 0u) { off = bitcast<u32>(y >> 5u) * stride + bitcast<u32>(y & 31) * 128u; }
  else { off = bitcast<u32>(y) * stride; }
  return (base + off) & MASK;
}
// v3d_row_limit: the last x whose pixel of the row lies inside display memory
fn row_limit(row: u32, tiled: u32) -> i32 {
  let room = 0x1000000u - row;
  if (room < 2u) { return -1; }
  if (tiled == 0u) { return i32(room / 2u) - 1; }
  let tiles = (room - 2u) / 4096u;
  let rest = (room - 2u) - tiles * 4096u;
  return i32(tiles * 64u + select(rest / 2u, 63u, rest >= 126u));
}
fn pixel_addr(row: u32, x: i32, tiled: u32) -> u32 {
  let ux = bitcast<u32>(x);
  if (tiled != 0u) { return (row + 2u * (ux & 63u) + (ux >> 6u) * 4096u) & MASK; }
  return (row + 2u * ux) & MASK;
}

// ---- texels --------------------------------------------------------------------------------------------------------

fn widen(v: u32, n: u32) -> u32 {
  var w = v << (8u - n);
  var s = n;
  loop { if (s >= 8u) { break; } w = w | (w >> s); s = s + n; }
  return w & 0xffu;
}
fn table_rgb(slot: u32, i: u32) -> vec4u {
  let w = tables[slot * 256u + (i & 0xffu)];
  return vec4u((w >> 16u) & 0xffu, (w >> 8u) & 0xffu, w & 0xffu, 0xffu);
}
// the format of a texel among formats, the formats of its TMU's batches (F_FMT0 or F_FMT1): of one format alone that
// constant, so its decode needs no switch
fn tex_format(format: u32, formats: u32) -> u32 {
  if (countOneBits(formats) == 1u) { return firstTrailingBit(formats); }
  return format;
}
// v3d_decode_texel: (r, g, b, a) of a texel of format, one of formats: the decode of a format no batch of the pipeline
// has is not compiled in (a texel of format 7 or 15 is 0, as in C)
fn decode(format: u32, dat: u32, slot: u32, formats: u32) -> vec4u {
  switch (format) {
    case 0u: { if ((formats & 0x1u) != 0u) { return vec4u(widen((dat >> 5u) & 7u, 3u), widen((dat >> 2u) & 7u, 3u), widen(dat & 3u, 2u), 0xffu); } }
    case 1u: { if ((formats & 0x2u) != 0u) { return table_rgb(slot, dat); } }
    case 2u: { if ((formats & 0x4u) != 0u) { return vec4u(dat, dat, dat, dat); } }
    case 3u: { if ((formats & 0x8u) != 0u) { return vec4u(dat, dat, dat, 0xffu); } }
    case 4u: { if ((formats & 0x10u) != 0u) { let i = widen(dat & 15u, 4u); return vec4u(i, i, i, widen((dat >> 4u) & 15u, 4u)); } }
    case 5u: { if ((formats & 0x20u) != 0u) { return table_rgb(slot, dat); } }
    case 6u: {
      if ((formats & 0x40u) != 0u) {
        let p = table_rgb(slot, dat);
        let r = ((p.x & 3u) << 6u) | ((p.y & 0xf0u) >> 2u) | (p.x & 3u);
        let g = ((p.y & 0xfu) << 4u) | ((p.z & 0xc0u) >> 4u) | ((p.y & 0xfu) >> 2u);
        let b = ((p.z & 0x3fu) << 2u) | ((p.z & 0x30u) >> 4u);
        let a = (p.x & 0xfcu) | ((p.x & 0xc0u) >> 6u);
        return vec4u(r, g, b, a);
      }
    }
    case 8u: {
      if ((formats & 0x100u) != 0u) {
        let c = dat & 0xffu;
        return vec4u(widen((c >> 5u) & 7u, 3u), widen((c >> 2u) & 7u, 3u), widen(c & 3u, 2u), dat >> 8u);
      }
    }
    case 9u: { if ((formats & 0x200u) != 0u) { let p = table_rgb(slot, dat & 0xffu); return vec4u(p.x, p.y, p.z, dat >> 8u); } }
    case 10u: { if ((formats & 0x400u) != 0u) { return vec4u(widen((dat >> 11u) & 31u, 5u), widen((dat >> 5u) & 63u, 6u), widen(dat & 31u, 5u), 0xffu); } }
    case 11u: {
      if ((formats & 0x800u) != 0u) {
        return vec4u(widen((dat >> 10u) & 31u, 5u), widen((dat >> 5u) & 31u, 5u), widen(dat & 31u, 5u),
                     select(0u, 0xffu, (dat & 0x8000u) != 0u));
      }
    }
    case 12u: {
      if ((formats & 0x1000u) != 0u) {
        return vec4u(widen((dat >> 8u) & 15u, 4u), widen((dat >> 4u) & 15u, 4u), widen(dat & 15u, 4u),
                     widen((dat >> 12u) & 15u, 4u));
      }
    }
    case 13u: { if ((formats & 0x2000u) != 0u) { return vec4u(dat & 0xffu, dat & 0xffu, dat & 0xffu, (dat >> 8u) & 0xffu); } }
    case 14u: { if ((formats & 0x4000u) != 0u) { let p = table_rgb(slot, dat & 0xffu); return vec4u(p.x, p.y, p.z, dat >> 8u); } }
    default: { }
  }
  return vec4u(0u);
}

// where a TMU's texels of one LOD lie and how they read: their base, the shift of a row, the format, 16-bit texels,
// the colour table's slot; one fetch's texels share it. formats is the TMU's (F_FMT0 or F_FMT1): of 16-bit formats
// alone (bits 8 to 15) or 8-bit ones alone the width is a constant, and so is the format of one alone.
struct TexLayout { base: u32, row_shift: u32, format: u32, is16: u32, slot: u32 };
fn tex_layout(so: u32, tmu: u32, lod: u32, packed: u32, formats: u32) -> TexLayout {
  let format = tex_format((states[so + 13u] >> (8u * tmu)) & 15u, formats);
  var is16 = (format >> 3u) & 1u;
  if ((formats & 0xffu) == 0u) { is16 = 1u; } else if ((formats & 0xff00u) == 0u) { is16 = 0u; }
  return TexLayout(states[so + 32u + 10u * tmu + lod], ((packed >> 18u) & 31u) + is16, format, is16,
                   states[so + 25u + tmu] % TABLE_SLOTS);
}
// the texel (s, t) of a TMU's LOD as layout L gives it, as its cache entry holds it
fn texel(L: TexLayout, s: i32, t: i32, formats: u32) -> vec4u {
  let addr = L.base + (bitcast<u32>(t) << L.row_shift) + bitcast<u32>(s) * (1u + L.is16);
  var dat: u32;
  if (L.is16 != 0u) { dat = rd16(addr); } else { dat = rd8(addr); }
  return decode(L.format, dat, L.slot, formats);
}

fn wrap(v: i32, mask: i32, clamp_on: bool) -> i32 {
  if ((v & ~mask) == 0) { return v; }
  if (clamp_on) { return clamp(v, 0, mask); }
  return v & mask;
}

struct Tex { c: vec4i, lod: i32, lod_frac: i32 };

// v3d_tmu_fetch with v3d_get_texture: TMU tmu's texel at the pixel; S, T, W its iterated values, lod its LOD (8.8)
fn tmu_fetch(so: u32, tmu: u32, s: vec2u, t: vec2u, w: vec2u, tmu_lod: i32) -> Tex {
  let formats = select(F_FMT0, F_FMT1, tmu == 1u);
  let mode = states[so + 9u + tmu];
  let tlod = states[so + 11u + tmu];
  var tex_s: i32;
  var tex_t: i32;
  var lod: i32;
  if ((mode & 1u) != 0u) {
    let rw = recip48(w);
    tex_s = bitcast<i32>(sar64(add64(mul64(sar64(add64(s, vec2u(1u << 13u, 0u)), 14u), rw), vec2u(1u << 29u, 0u)), 30u).x);
    tex_t = bitcast<i32>(sar64(add64(mul64(sar64(add64(t, vec2u(1u << 13u, 0u)), 14u), rw), vec2u(1u << 29u, 0u)), 30u).x);
    lod = tmu_lod + (fastlog(rw) - (16 << 8u));
  } else {
    tex_s = bitcast<i32>(sar64(s, 28u).x);
    tex_t = bitcast<i32>(sar64(t, 28u).x);
    lod = tmu_lod;
  }
  let lod_min = min(i32((tlod & 0x3fu) << 6u), 0x800);
  let lod_max = min(i32(((tlod >> 6u) & 0x3fu) << 6u), 0x800);
  if (lod < lod_min) { lod = lod_min; } else if (lod > lod_max) { lod = lod_max; }
  let lod_frac = lod & 0xff;
  lod = lod >> 8u;
  let slot = u32(lod);
  let packed = states[so + 52u + 10u * tmu + slot];
  let w_mask = i32(packed & 0x1ffu);
  let h_mask = i32((packed >> 9u) & 0x1ffu);
  let tex_lod = (packed >> 23u) & 31u;
  if ((tlod & (1u << 28u)) != 0u && (tex_s & 0x1000) != 0) { tex_s = ~tex_s; }
  if ((tlod & (1u << 29u)) != 0u && (tex_t & 0x1000) != 0) { tex_t = ~tex_t; }
  let clamp_s = (mode & (1u << 6u)) != 0u;
  let clamp_t = (mode & (1u << 7u)) != 0u;
  var c: vec4i;
  if ((states[so + 13u] & (1u << 16u)) != 0u && (mode & 6u) != 0u) {
    tex_s = tex_s - (1 << (3u + tex_lod));
    tex_t = tex_t - (1 << (3u + tex_lod));
    var si = tex_s >> tex_lod;
    var ti = tex_t >> tex_lod;
    let ds = si & 0xf;
    let dt = ti & 0xf;
    si = si >> 4u;
    ti = ti >> 4u;
    let d0 = (16 - ds) * (16 - dt); let d1 = ds * (16 - dt); let d2 = (16 - ds) * dt; let d3 = ds * dt;
    let s0 = wrap(si, w_mask, clamp_s); let s1 = wrap(si + 1, w_mask, clamp_s);
    let t0 = wrap(ti, h_mask, clamp_t); let t1 = wrap(ti + 1, h_mask, clamp_t);
    let L = tex_layout(so, tmu, slot, packed, formats);
    let a = vec4i(texel(L, s0, t0, formats)); let b = vec4i(texel(L, s1, t0, formats));
    let e = vec4i(texel(L, s0, t1, formats)); let f = vec4i(texel(L, s1, t1, formats));
    c = (a * d0 + b * d1 + e * d2 + f * d3) >> vec4u(8u);
  } else {
    let si = wrap(tex_s >> (4u + tex_lod), w_mask, clamp_s);
    let ti = wrap(tex_t >> (4u + tex_lod), h_mask, clamp_t);
    c = vec4i(texel(tex_layout(so, tmu, slot, packed, formats), si, ti, formats));
  }
  return Tex(c, lod, lod_frac);
}

// a TMU combine unit's factor (tc_mselect / tca_mselect): its own texel, the other's alpha, detail, LOD fraction
fn tmu_factor(sel: u32, own: vec4i, other_a: i32, detail: u32, lod: i32, lod_frac: i32, alpha: bool) -> i32 {
  switch (sel) {
    case 1u: { return select(own.w, own.x, !alpha); }
    case 2u: { return other_a; }
    case 3u: { return own.w; }
    case 4u: {
      var f = ((i32((detail >> 8u) & 0x3fu)) - lod) << ((detail >> 16u) & 7u);
      if (f > i32(detail & 0xffu)) { f = i32(detail & 0xffu); }
      return f;
    }
    case 5u: { return lod_frac; }
    default: { return 0; }
  }
}

// ---- dither ------------------------------------------------------------------------------------------------------

fn dmatrix(x: u32, y: u32) -> u32 {
  let x0 = x & 1u; let x1 = (x >> 1u) & 1u; let y0 = y & 1u; let y1 = (y >> 1u) & 1u;
  return ((y0 ^ x0) << 3u) | (y0 << 2u) | ((y1 ^ x1) << 1u) | y1;
}
fn dmatrix2(x: u32, y: u32) -> u32 {
  if ((y & 1u) == 0u) { return select(8u, 10u, (x & 1u) != 0u); }
  return select(11u, 9u, (x & 1u) != 0u);
}
fn dither5(v: u32, m: u32) -> u32 { return ((v << 1u) - (v >> 4u) + (v >> 7u) + m) >> 4u; }
fn dither6(v: u32, m: u32) -> u32 { return ((v << 2u) - (v >> 4u) + (v >> 6u) + m) >> 4u; }
// RGB565 of an 8-bit colour, dithered (4 x 4, or 2 x 2) or truncated
fn to565(r: u32, g: u32, b: u32, dither: bool, two: bool, x: u32, y: u32) -> u32 {
  if (!dither) { return (b >> 3u) | ((g >> 2u) << 5u) | ((r >> 3u) << 11u); }
  var m: u32;
  if (two) { m = dmatrix2(x, y); } else { m = dmatrix(x & 3u, y & 3u); }
  return dither5(b, m) | (dither6(g, m) << 5u) | (dither5(r, m) << 11u);
}
// the subtractive dither of a destination channel read back (v3d_dithersub_*)
fn dsub(v: i32, green: bool, two: bool, x: u32, y: u32) -> i32 {
  if (two) {
    let m = i32(dmatrix2(x, y));
    if (green) { return select(min(v + 2 - m / 4, 255), 0, v < 2); }
    return select(min(v + (10 - m) / 2, 255), 0, v < 4);
  }
  let m = i32(dmatrix(x & 3u, y & 3u));
  if (green) { return select(min(v + (28 - m) / 4 - 4, 255), 0, v < 2); }
  return select(min(v + (26 - m) / 2 - 8, 255), 0, v < 4);
}

// ---- the pixel pipeline ------------------------------------------------------------------------------------------

struct Out { color: u32, aux: u32, wrote_color: bool, wrote_aux: bool };

fn alpha_test(func: u32, a: i32, r: i32) -> bool {
  switch (func) {
    case 0u: { return false; }
    case 1u: { return a < r; }
    case 2u: { return a == r; }
    case 3u: { return a <= r; }
    case 4u: { return a > r; }
    case 5u: { return a != r; }
    case 6u: { return a >= r; }
    default: { return true; }
  }
}

// one pixel of the triangle at ti with state so: x, the row (triangle space y and the buffer's row_y), the iterator
// steps from vertex A (nx) and from the first row (ny), the span part's start and end for the perspective LOD, the
// stipple bit, the colour and aux words' pixel values; returns what to store
fn shade(ti: u32, so: u32, x: i32, row_y: i32, nx: i32, ny: i32, part_start: i32, part_end: i32, stipple_ok: bool,
         dest: u32, aux: u32) -> Out {
  var o = Out(dest, aux, false, false);
  let fbz = states[so];
  let cp = states[so + 1u];
  let am = states[so + 2u];
  let fog_mode = states[so + 3u];
  let za = states[so + 5u];
  let ux = bitcast<u32>(x);
  let uy = bitcast<u32>(row_y);
  // the iterated values
  let z = bitcast<i32>(tris[ti + 16u]) + bitcast<i32>(tris[ti + 26u]) * ny + bitcast<i32>(tris[ti + 21u]) * nx;
  let w = add64(add64(at64(ti + 27u), mul64i(at64(ti + 31u), ny)), mul64i(at64(ti + 29u), nx));
  // the W-buffer depth
  var w_depth: i32;
  if ((w.y & 0xffffu) != 0u) { w_depth = 0; }
  else if ((w.x & 0xffff0000u) == 0u) { w_depth = 0xf001; }
  else {
    let e = i32(min(countLeadingZeros((w.x >> 16u) << 16u), 15u));
    let mant = i32((~w.x >> u32(19 - e)) & 0xfffu);
    w_depth = min((e << 12u) + mant + 1, 0xffff);
  }
  if (F_RARE && (fbz & (1u << 2u)) != 0u && !stipple_ok) { return o; }
  var new_depth: i32;
  if ((fbz & (1u << 3u)) != 0u) { new_depth = w_depth; } else { new_depth = clamp16(z >> 12u); }
  if ((fbz & (1u << 16u)) != 0u) { new_depth = clamp16(new_depth + i32(bitcast<i32>(za << 16u) >> 16u)); }
  if ((fbz & (1u << 4u)) != 0u) {
    let old_depth = i32(aux);
    let comp = select(new_depth, i32(za & 0xffffu), (fbz & (1u << 20u)) != 0u);
    if (!alpha_test((fbz >> 5u) & 7u, comp, old_depth)) { return o; }
  }
  // the texture units
  var tex = vec4i(0);
  if ((cp & (1u << 27u)) != 0u) {
    var tl = vec2i(bitcast<i32>(tris[ti + 69u]), bitcast<i32>(tris[ti + 70u]));
    // which TMUs give a texel (the combine below): TMU0 unless it passes TMU1's through, TMU1 unless TMU0 is local
    let tm0s = states[so + 9u];
    let local_s = (tm0s & 0x00643000u) == 0x00241000u;
    let fetch = vec2<bool>(!F_TMU1 || local_s || (tm0s & 0x3ffff000u) != 0u, F_TMU1 && !local_s);
    // each fetched TMU's S, T and W at the start of the pixel's row (start + d/dY * rows): the pixel's values and its
    // span part's middle add d/dX times their columns to them
    var row_s: array<vec2u, 2>;
    var row_t: array<vec2u, 2>;
    var row_w: array<vec2u, 2>;
    for (var u = 0u; u < 2u; u = u + 1u) {
      if (!fetch[u]) { continue; }
      let m = ti + 33u + 18u * u;
      row_s[u] = add64(at64(m), mul64i(at64(m + 12u), ny));
      row_t[u] = add64(at64(m + 2u), mul64i(at64(m + 14u), ny));
      row_w[u] = add64(at64(m + 4u), mul64i(at64(m + 16u), ny));
    }
    if (F_SPAN_LOD && (tris[ti] & 4u) != 0u) {   // a LOD each span part (v3d_update_span_part_lod)
      let half = (part_end - part_start) / 2;
      let nps = nx - (x - part_start);
      for (var u = 0u; u < 2u; u = u + 1u) {
        // a TMU that gives no texel needs no LOD
        if (!fetch[u] || (states[so + 9u + u] & 1u) == 0u) { continue; }
        let m = ti + 33u + 18u * u;
        // the part's middle column: its start's steps plus half, one product (the sums wrap as the C sums do)
        let ms = add64(row_s[u], mul64i(at64(m + 6u), nps + half));
        let mt = add64(row_t[u], mul64i(at64(m + 8u), nps + half));
        let mw = add64(row_w[u], mul64i(at64(m + 10u), nps + half));
        var base = bitcast<i32>(tris[ti + 71u + u]);
        if (!le0_64(mw)) {
          let ts = f32_64(ms) / f32_64(mw);
          let tt = f32_64(mt) / f32_64(mw);
          let k = 1.0 / 4294967296.0;
          base = lod_from_gradients((f32_64(at64(m + 6u)) - ts * f32_64(at64(m + 10u))) * k,
                                    (f32_64(at64(m + 8u)) - tt * f32_64(at64(m + 10u))) * k,
                                    (f32_64(at64(m + 12u)) - ts * f32_64(at64(m + 16u))) * k,
                                    (f32_64(at64(m + 14u)) - tt * f32_64(at64(m + 16u))) * k);
        }
        tl[u] = base + bitcast<i32>(tris[ti + 73u + u]);
      }
    }
    let m0 = ti + 33u;
    let m1 = ti + 51u;
    let tm0 = states[so + 9u];
    let tm1 = states[so + 10u];
    let local = (tm0 & 0x00643000u) == 0x00241000u;
    if (!F_TMU1 || local || (tm0 & 0x3ffff000u) != 0u) {
      // TMU1 (unless TMU0 combines its own alone), its combine, then TMU0 and its combine with TMU1 as other
      var t1 = Tex(vec4i(0), 0, 0);
      if (F_TMU1 && !local) {
        t1 = tmu_fetch(so, 1u, add64(row_s[1], mul64i(at64(m1 + 6u), nx)), add64(row_t[1], mul64i(at64(m1 + 8u), nx)),
          add64(row_w[1], mul64i(at64(m1 + 10u), nx)), tl.y);
        let det1 = states[so + 15u];
        var c_rev = (tm1 & (1u << 17u)) == 0u;
        var a_rev = (tm1 & (1u << 26u)) == 0u;
        if ((tm1 & (1u << 30u)) != 0u && (t1.lod & 1) != 0) { c_rev = !c_rev; a_rev = !a_rev; }
        if ((tm1 & (1u << 13u)) != 0u) {
          let sel = (tm1 >> 14u) & 7u;
          var f = vec3i(0);
          if (sel == 1u) { f = t1.c.xyz; } else if (sel != 2u) { f = vec3i(tmu_factor(sel, t1.c, 0, det1, t1.lod, t1.lod_frac, false)); }
          var r: vec3i;
          if (!c_rev) { r = (-t1.c.xyz * (f + vec3i(1))) >> vec3u(8u); }
          else { r = (-t1.c.xyz * ((f ^ vec3i(0xff)) + vec3i(1))) >> vec3u(8u); }
          if ((tm1 & (1u << 18u)) != 0u) { r = r + t1.c.xyz; } else if ((tm1 & (1u << 19u)) != 0u) { r = r + vec3i(t1.c.w); }
          t1.c = vec4i(clamp(r, vec3i(0), vec3i(255)), t1.c.w);
        }
        if ((tm1 & (1u << 22u)) != 0u) {
          let sel = (tm1 >> 23u) & 7u;
          var f = 0;
          if (sel == 1u || sel == 3u) { f = t1.c.w; } else if (sel != 2u) { f = tmu_factor(sel, t1.c, 0, det1, t1.lod, t1.lod_frac, true); }
          var a: i32;
          if (!a_rev) { a = (-t1.c.w * (f + 1)) >> 8u; } else { a = (-t1.c.w * ((f ^ 0xff) + 1)) >> 8u; }
          if ((tm1 & ((1u << 27u) | (1u << 28u))) != 0u) { a = a + t1.c.w; }
          t1.c.w = clamp8(a);
        }
      }
      let t0 = tmu_fetch(so, 0u, add64(row_s[0], mul64i(at64(m0 + 6u), nx)), add64(row_t[0], mul64i(at64(m0 + 8u), nx)),
        add64(row_w[0], mul64i(at64(m0 + 10u), nx)), tl.x);
      if (local) {
        tex = t0.c;
      } else {
        let det0 = states[so + 14u];
        var c_rev = (tm0 & (1u << 17u)) == 0u;
        var a_rev = (tm0 & (1u << 26u)) == 0u;
        if ((tm0 & (1u << 30u)) != 0u && (t0.lod & 1) != 0) { c_rev = !c_rev; a_rev = !a_rev; }
        var c = select(t1.c.xyz, vec3i(0), (tm0 & (1u << 12u)) != 0u);
        if ((tm0 & (1u << 13u)) != 0u) { c = c - t0.c.xyz; }
        let sel = (tm0 >> 14u) & 7u;
        var f = vec3i(0);
        if (sel == 1u) { f = t0.c.xyz; } else { f = vec3i(tmu_factor(sel, t0.c, t1.c.w, det0, t0.lod, t0.lod_frac, false)); }
        if (!c_rev) { c = (c * (f + vec3i(1))) >> vec3u(8u); } else { c = (c * ((f ^ vec3i(0xff)) + vec3i(1))) >> vec3u(8u); }
        if ((tm0 & (1u << 18u)) != 0u) { c = c + t0.c.xyz; } else if ((tm0 & (1u << 19u)) != 0u) { c = c + vec3i(t0.c.w); }
        var a = select(t1.c.w, 0, (tm0 & (1u << 21u)) != 0u);
        if ((tm0 & (1u << 22u)) != 0u) { a = a - t0.c.w; }
        let asel = (tm0 >> 23u) & 7u;
        var fa = 0;
        if (asel == 1u || asel == 3u) { fa = t0.c.w; } else { fa = tmu_factor(asel, t0.c, t1.c.w, det0, t0.lod, t0.lod_frac, true); }
        if (a_rev) { a = (a * ((fa ^ 0xff) + 1)) >> 8u; } else { a = (a * (fa + 1)) >> 8u; }
        if ((tm0 & ((1u << 27u) | (1u << 28u))) != 0u) { a = a + t0.c.w; }
        tex = vec4i(clamp(c, vec3i(0), vec3i(255)), clamp8(a));
        if ((tm0 & (1u << 20u)) != 0u) { tex = vec4i(tex.xyz ^ vec3i(0xff), tex.w); }
        if ((tm0 & (1u << 29u)) != 0u) { tex.w = tex.w ^ 0xff; }
      }
    } else {
      // TMU0 passes TMU1's texel through
      tex = tmu_fetch(so, 1u, add64(row_s[1], mul64i(at64(m1 + 6u), nx)), add64(row_t[1], mul64i(at64(m1 + 8u), nx)),
        add64(row_w[1], mul64i(at64(m1 + 10u), nx)), tl.y).c;
    }
  }
  if ((states[so + 13u] & (1u << 18u)) != 0u) { tex = vec4i(0, 0, 0, tex.w); }
  // the colour combine unit, with the iterated colour and alpha
  let ir = bitcast<i32>(tris[ti + 12u]) + bitcast<i32>(tris[ti + 22u]) * ny + bitcast<i32>(tris[ti + 17u]) * nx;
  let ig = bitcast<i32>(tris[ti + 13u]) + bitcast<i32>(tris[ti + 23u]) * ny + bitcast<i32>(tris[ti + 18u]) * nx;
  let ib = bitcast<i32>(tris[ti + 14u]) + bitcast<i32>(tris[ti + 24u]) * ny + bitcast<i32>(tris[ti + 19u]) * nx;
  let ia = bitcast<i32>(tris[ti + 15u]) + bitcast<i32>(tris[ti + 25u]) * ny + bitcast<i32>(tris[ti + 20u]) * nx;
  let color0 = states[so + 7u];
  let color1 = states[so + 8u];
  let iter = vec3i(clamp8(ir >> 12u), clamp8(ig >> 12u), clamp8(ib >> 12u));
  var sel_local = (cp & (1u << 4u)) != 0u;
  if ((cp & (1u << 7u)) != 0u) { sel_local = (tex.w & 0x80) != 0; }
  var clocal: vec3i;
  if (sel_local) { clocal = vec3i(i32((color0 >> 16u) & 0xffu), i32((color0 >> 8u) & 0xffu), i32(color0 & 0xffu)); }
  else { clocal = iter; }
  var cother = vec3i(0);
  switch (cp & 3u) {
    case 0u: { cother = iter; }
    case 1u: { cother = tex.xyz; }
    case 2u: { cother = vec3i(i32((color1 >> 16u) & 0xffu), i32((color1 >> 8u) & 0xffu), i32(color1 & 0xffu)); }
    default: { cother = vec3i(0); }
  }
  let ck = states[so + 6u];
  if (F_RARE && (fbz & (1u << 1u)) != 0u && cother.x == i32((ck >> 16u) & 0xffu) && cother.y == i32((ck >> 8u) & 0xffu) &&
      cother.z == i32(ck & 0xffu)) { return o; }
  var alocal = 0xff;
  switch ((cp >> 5u) & 3u) {
    case 0u: { alocal = clamp8(ia >> 12u); }
    case 1u: { alocal = i32(color0 >> 24u); }
    case 2u: { alocal = clamp8(z >> 20u); }
    default: { alocal = 0xff; }
  }
  var aother = 0;
  switch ((cp >> 2u) & 3u) {
    case 0u: { aother = clamp8(ia >> 12u); }
    case 1u: { aother = tex.w; }
    case 2u: { aother = i32(color1 >> 24u); }
    default: { aother = 0; }
  }
  if (F_RARE && (fbz & (1u << 13u)) != 0u && (aother & 1) == 0) { return o; }
  var src = select(cother, vec3i(0), (cp & (1u << 8u)) != 0u);
  var src_a = select(aother, 0, (cp & (1u << 17u)) != 0u);
  if ((cp & (1u << 9u)) != 0u) { src = src - clocal; }
  if ((cp & (1u << 18u)) != 0u) { src_a = src_a - alocal; }
  var msel = vec3i(0);
  switch ((cp >> 10u) & 7u) {
    case 1u: { msel = clocal; }
    case 2u: { msel = vec3i(aother); }
    case 3u: { msel = vec3i(alocal); }
    case 4u: { msel = vec3i(tex.w); }
    case 5u: { msel = tex.xyz; }
    default: { msel = vec3i(0); }
  }
  var msel_a = 0;
  switch ((cp >> 19u) & 7u) {
    case 1u: { msel_a = alocal; }
    case 2u: { msel_a = aother; }
    case 3u: { msel_a = alocal; }
    case 4u: { msel_a = tex.w; }
    default: { msel_a = 0; }
  }
  if ((cp & (1u << 13u)) == 0u) { msel = msel ^ vec3i(0xff); }
  msel = msel + vec3i(1);
  if ((cp & (1u << 22u)) == 0u) { msel_a = msel_a ^ 0xff; }
  msel_a = msel_a + 1;
  src = (src * msel) >> vec3u(8u);
  src_a = (src_a * msel_a) >> 8u;
  switch ((cp >> 14u) & 3u) {
    case 1u: { src = src + clocal; }
    case 2u: { src = src + vec3i(alocal); }
    default: { }
  }
  if (((cp >> 23u) & 3u) != 0u) { src_a = src_a + alocal; }
  src = clamp(src, vec3i(0), vec3i(255));
  src_a = clamp8(src_a);
  if ((cp & (1u << 16u)) != 0u) { src = src ^ vec3i(0xff); }
  if ((cp & (1u << 25u)) != 0u) { src_a = src_a ^ 0xff; }
  let colbfog = src;
  // fog
  if (F_FOG && (fog_mode & 1u) != 0u) {
    let fc = states[so + 4u];
    let fog_c = vec3i(i32((fc >> 16u) & 0xffu), i32((fc >> 8u) & 0xffu), i32(fc & 0xffu));
    if ((fog_mode & 0x20u) != 0u) {
      src = src + fog_c;
    } else {
      var f = select(fog_c, vec3i(0), (fog_mode & 2u) != 0u);
      if ((fog_mode & 4u) == 0u) { f = f - src; }
      var fog_a = 0;
      switch (fog_mode & 0x18u) {
        case 0u: {
          let idx = u32(w_depth >> 10u) & 0x3fu;
          let e = (states[so + 72u + idx / 2u] >> (16u * (idx & 1u))) & 0xffffu;
          fog_a = i32(e & 0xffu) + ((i32((e >> 8u) & 0xffu) * ((w_depth >> 2u) & 0xff)) >> 10u);
        }
        case 0x10u: { fog_a = (z >> 20u) & 0xff; }
        case 0x08u: { fog_a = clamp8(ia >> 12u); }
        default: { fog_a = clamp8(i32(w.y & 0xffu)); }
      }
      fog_a = fog_a + 1;
      f = (f * fog_a) >> vec3u(8u);
      if ((fog_mode & 4u) != 0u) { src = f; } else { src = src + f; }
    }
    src = clamp(src, vec3i(0), vec3i(255));
  }
  if ((am & 1u) != 0u && !alpha_test((am >> 1u) & 7u, src_a, i32(am >> 24u))) { return o; }
  // the destination's colour and alpha, for the blend
  var dest_c = vec3i(i32((dest >> 8u) & 0xf8u), i32((dest >> 3u) & 0xfcu), i32((dest << 3u) & 0xf8u));
  dest_c = dest_c | vec3i(dest_c.x >> 5u, dest_c.y >> 6u, dest_c.z >> 5u);
  var dest_a = 0xff;
  if ((fbz & (1u << 18u)) != 0u) { dest_a = i32(aux); }
  if ((am & (1u << 4u)) != 0u) {
    let dither_sub = F_RARE && (fbz & (1u << 19u)) != 0u && (states[so + 13u] & (1u << 17u)) != 0u;
    let two = (fbz & (1u << 11u)) != 0u;
    if (dither_sub) {
      dest_c = vec3i(dsub(dest_c.x, false, two, ux, uy), dsub(dest_c.y, true, two, ux, uy), dsub(dest_c.z, false, two, ux, uy));
    }
    let src_f = (am >> 8u) & 0xfu;
    let dst_f = (am >> 12u) & 0xfu;
    var nd2: vec3i;
    switch (dst_f) {
      case 0u: { nd2 = vec3i(0); }
      case 1u: { nd2 = (dest_c * src_a) / 255; }
      case 2u: { nd2 = (dest_c * src) / 255; }
      case 3u: { nd2 = (dest_c * dest_a) / 255; }
      case 4u: { nd2 = dest_c; }
      case 5u: { nd2 = (dest_c * (255 - src_a)) / 255; }
      case 6u: { nd2 = (dest_c * (vec3i(255) - src)) / 255; }
      case 7u: { nd2 = (dest_c * (255 - dest_a)) / 255; }
      case 15u: { nd2 = (dest_c * colbfog) / 255; }
      default: { nd2 = vec3i(0); }
    }
    switch (src_f) {
      case 0u: { src = vec3i(0); }
      case 1u: { src = (src * src_a) / 255; }
      case 2u: { src = (src * dest_c) / 255; }
      case 3u: { src = (src * dest_a) / 255; }
      case 4u: { }
      case 5u: { src = (src * (255 - src_a)) / 255; }
      case 6u: { src = (src * (vec3i(255) - dest_c)) / 255; }
      case 7u: { src = (src * (255 - dest_a)) / 255; }
      case 15u: { src = (src * min(src_a, 255 - dest_a)) / 255; }
      default: { }
    }
    src = clamp(src + nd2, vec3i(0), vec3i(255));
    src_a = (select(0, dest_a * 256, ((am >> 20u) & 0xfu) == 4u) + select(0, src_a * 256, ((am >> 16u) & 0xfu) == 4u)) >> 8u;
  }
  let c565 = to565(u32(src.x), u32(src.y), u32(src.z), (fbz & (1u << 8u)) != 0u, (fbz & (1u << 11u)) != 0u, ux, uy);
  if ((fbz & (1u << 9u)) != 0u) { o.color = c565; o.wrote_color = true; }
  if ((fbz & ((1u << 10u) | (1u << 18u))) == ((1u << 10u) | (1u << 18u))) { o.aux = u32(src_a) & 0xffffu; o.wrote_aux = true; }
  else if ((fbz & ((1u << 10u) | (1u << 4u))) == ((1u << 10u) | (1u << 4u))) { o.aux = u32(new_depth) & 0xffffu; o.wrote_aux = true; }
  return o;
}

// the span of row y of a triangle (v3d_half_triangle): (x, x2) after the clip rectangle and 1, or 0 in z for none
fn span(ti: u32, so: u32, y: i32) -> vec3i {
  let fbz = states[so];
  let ax = bitcast<i32>(tris[ti + 2u]);
  let ay = bitcast<i32>(tris[ti + 3u]);
  let bx = bitcast<i32>(tris[ti + 4u]);
  let by = bitcast<i32>(tris[ti + 5u]);
  let xdir = bitcast<i32>(tris[ti + 9u]);
  let real_y = (y << 4u) + 8;
  var x = (ax << 12u) + ((bitcast<i32>(tris[ti + 7u]) * (real_y - ay)) >> 4u);
  var x2: i32;
  if (real_y < by) { x2 = (ax << 12u) + ((bitcast<i32>(tris[ti + 6u]) * (real_y - ay)) >> 4u); }
  else { x2 = (bx << 12u) + ((bitcast<i32>(tris[ti + 8u]) * (real_y - by)) >> 4u); }
  if (xdir > 0) { x2 = x2 - (1 << 16u); } else { x = x - (1 << 16u); }
  x = (x + 0x7000) >> 16u;
  x2 = (x2 + 0x7000) >> 16u;
  let clip = (fbz & 1u) != 0u;
  let cl = select(0, i32(states[so + 21u] & 0xffffu), clip);
  let cr = select(4096, i32(states[so + 21u] >> 16u), clip);
  if (clip || ((x | x2) & ~0xfff) != 0) {
    if (xdir > 0) {
      if (x < cl) { x = cl; }
      if (x2 >= cr) { x2 = cr - 1; }
    } else {
      if (x >= cr) { x = cr - 1; }
      if (x2 < cl) { x2 = cl; }
    }
  }
  if ((x2 < x && xdir > 0) || (x2 > x && xdir < 0)) { return vec3i(0); }
  return vec3i(x, x2, 1);
}

// the pixels a rotating stipple stepped through before pixel x of row y: every pixel of the triangle's earlier rows
// from ys and of this row before x, each row up to its last pixel inside display memory (v3d_half_triangle steps the
// stipple after its skip of pixels past that)
fn stipple_steps(ti: u32, so: u32, ys: i32, y: i32, x: i32) -> u32 {
  var n = 0u;
  for (var r = ys; r < y; r = r + 1) {
    let sp = span(ti, so, r);
    if (sp.z == 0) { continue; }
    let lo = min(sp.x, sp.y);
    let hi = min(max(sp.x, sp.y), row_limit_for(so, r));
    if (hi >= lo) { n = n + u32(hi - lo + 1); }
  }
  let sp = span(ti, so, y);
  let lim = row_limit_for(so, y);
  if (bitcast<i32>(tris[ti + 9u]) > 0) { n = n + u32(max(x - sp.x, 0)); }
  else { for (var c = sp.x; c > x; c = c - 1) { if (c <= lim) { n = n + 1u; } } }
  return n;
}

// the last pixel of row y inside display memory for the triangle's state: the colour row's, and the aux row's when
// depth or alpha planes are on
fn row_limit_for(so: u32, y: i32) -> i32 {
  let fbz = states[so];
  let row_y = select(y, batch.y_origin - y, batch.flip != 0u);
  var lim = row_limit(row_addr(batch.draw_offset, row_y, batch.row_width, batch.col_tiled), batch.col_tiled);
  if ((fbz & ((1u << 4u) | (1u << 18u))) != 0u) {
    lim = min(lim, row_limit(row_addr(batch.aux_offset, row_y, batch.aux_row_width, batch.aux_tiled), batch.aux_tiled));
  }
  return lim;
}

// the odd thread of a colour word hands the word, its aux word and what it wrote to the even one, which stores them
var<workgroup> pair_cw: array<u32, 64>;
var<workgroup> pair_aw: array<u32, 64>;
var<workgroup> pair_dirty: array<u32, 64>;

@compute @workgroup_size(8, 8)
fn main(@builtin(workgroup_id) wg: vec3u, @builtin(local_invocation_id) lid: vec3u,
        @builtin(local_invocation_index) li: u32) {
  // a workgroup's tile is 8 x 8 pixels (four colour words a row), BIN / 8 tiles along a bin's side
  let bx = wg.x / 2u;
  let by = wg.y / 2u;
  if (bx >= batch.bins_w || by >= batch.bins_h) { return; }
  let header = batch.bin_base + (by * batch.bins_w + bx) * 2u;
  let list = bins[header];
  let count = bins[header + 1u];
  if (count == 0u) { return; }
  let py = batch.origin_y + i32(wg.y * 8u + lid.y);
  let pe = batch.origin_x + i32((wg.x * 4u + (lid.x >> 1u)) * 2u);   // (wg.x * 4 + lid.x / 2) * 2: the word's first pixel
  let k = i32(lid.x & 1u);   // lid.x % 2: the thread's pixel of the word's two
  let row_y = select(py, batch.y_origin - py, batch.flip != 0u);
  let fb_row = row_addr(batch.draw_offset, row_y, batch.row_width, batch.col_tiled);
  let aux_row = row_addr(batch.aux_offset, row_y, batch.aux_row_width, batch.aux_tiled);
  let p = select((fb_row >> 1u) & 1u, 0u, batch.col_tiled != 0u);
  let x0 = pe - i32(p);
  let x = x0 + k;
  let fb_limit = row_limit(fb_row, batch.col_tiled);
  let aux_limit = row_limit(aux_row, batch.aux_tiled);
  // the colour word of the pair, and the aux words of its two pixels (one word when they share it): this thread's
  // pixel is the word's half sh and the half h of aux word aw1 (use_aw1) or aw0
  let ci = pixel_addr(fb_row, x0, batch.col_tiled) >> 2u;
  let ai0 = pixel_addr(aux_row, x0, batch.aux_tiled) >> 2u;
  let ai1 = pixel_addr(aux_row, x0 + 1, batch.aux_tiled) >> 2u;
  let ah0 = (pixel_addr(aux_row, x0, batch.aux_tiled) >> 1u) & 1u;
  let ah1 = (pixel_addr(aux_row, x0 + 1, batch.aux_tiled) >> 1u) & 1u;
  let sh = u32(k) * 16u;
  let h = select(ah0, ah1, k == 1) * 16u;
  let use_aw1 = k == 1 && ai1 != ai0;
  var cw = vram[ci];
  var aw0 = vram[ai0];
  var aw1 = vram[ai1];
  var dirty_c = false;
  var dirty_a = false;
  // the tile's box: rows ty to ty + 7, columns from one left of its first word's (a linear row's word may start at an
  // odd pixel) to its last pixel; an item whose box misses it writes none of its pixels
  let ty = batch.origin_y + i32(wg.y * 8u);
  let tx = batch.origin_x + i32(wg.x * 8u) - 1;
  for (var i = 0u; i < count; i = i + 1u) {
    let ti = (batch.tri_base + bins[list + i]) * TRI_WORDS;
    if (bitcast<i32>(tris[ti + 76u]) < tx || bitcast<i32>(tris[ti + 75u]) > tx + 8 ||
        bitcast<i32>(tris[ti + 78u]) < ty || bitcast<i32>(tris[ti + 77u]) > ty + 7) { continue; }
    let flags = tris[ti];
    let so = tris[ti + 1u] * STATE_WORDS;
    let fbz = states[so];
    if ((flags & 1u) != 0u) {
      // fastfill (v3d_fastfill): the clip rectangle's rows and columns
      if (py < bitcast<i32>(tris[ti + 77u]) || py > bitcast<i32>(tris[ti + 78u]) || row_y < 0) { continue; }
      if (x < bitcast<i32>(tris[ti + 75u]) || x > bitcast<i32>(tris[ti + 76u])) { continue; }
      let c1 = states[so + 8u];
      let dith = (fbz & (1u << 8u)) != 0u && (flags & 2u) == 0u;
      if ((fbz & (1u << 9u)) != 0u && x <= fb_limit) {
        let v = to565((c1 >> 16u) & 0xffu, (c1 >> 8u) & 0xffu, c1 & 0xffu, dith, (fbz & (1u << 11u)) != 0u,
                      bitcast<u32>(x), bitcast<u32>(row_y));
        cw = (cw & ~(0xffffu << sh)) | (v << sh);
        dirty_c = true;
      }
      if ((fbz & (1u << 10u)) != 0u && x <= aux_limit) {
        let za = states[so + 5u] & 0xffffu;
        if (use_aw1) { aw1 = (aw1 & ~(0xffffu << h)) | (za << h); } else { aw0 = (aw0 & ~(0xffffu << h)) | (za << h); }
        dirty_a = true;
      }
      continue;
    }
    // the triangle's rows, clipped (v3d_half_triangle)
    let ys0 = bitcast<i32>(tris[ti + 10u]);
    var ys = ys0;
    var ye = bitcast<i32>(tris[ti + 11u]);
    if ((fbz & 1u) != 0u) {
      let clip_y = states[so + 22u];
      if (ys < i32(clip_y & 0xffffu)) { ys = i32(clip_y & 0xffffu); }
      if (ye >= i32(clip_y >> 16u)) { ye = i32(clip_y >> 16u); }
    }
    if (py < ys || py >= ye) { continue; }
    let sp = span(ti, so, py);
    let xdir = bitcast<i32>(tris[ti + 9u]);
    if (sp.z == 0) { continue; }
    var x_limit = fb_limit;
    if ((fbz & ((1u << 4u) | (1u << 18u))) != 0u) { x_limit = min(x_limit, aux_limit); }
    if (x < min(sp.x, sp.y) || x > max(sp.x, sp.y) || x > x_limit) { continue; }
    let xa = ((bitcast<i32>(tris[ti + 2u]) << 12u) + 0x7000) >> 16u;
    var stipple_ok = true;
    if (F_RARE && (fbz & (1u << 2u)) != 0u) {
      let pattern = tris[ti + 79u];
      if ((fbz & (1u << 12u)) != 0u) {
        stipple_ok = (pattern & (1u << ((bitcast<u32>(row_y & 3) << 3u) | (~bitcast<u32>(x) & 7u)))) != 0u;
      } else {
        let n = (stipple_steps(ti, so, ys, py, x) + 1u) & 31u;
        let rot = (pattern << n) | select(pattern >> (32u - n), 0u, n == 0u);
        stipple_ok = (rot & 0x80000000u) != 0u;
      }
    }
    // the span part of the pixel, for a LOD each part
    let part = ((x - sp.x) * xdir) / 8;
    let part_start = sp.x + part * 8 * xdir;
    var part_end: i32;
    if (xdir > 0) { part_end = min(part_start + 7, sp.y); } else { part_end = max(part_start - 7, sp.y); }
    var aux_val: u32;
    if (use_aw1) { aux_val = (aw1 >> h) & 0xffffu; } else { aux_val = (aw0 >> h) & 0xffffu; }
    let o = shade(ti, so, x, row_y, x - xa, py - ys0, part_start, part_end, stipple_ok, (cw >> sh) & 0xffffu, aux_val);
    if (o.wrote_color) { cw = (cw & ~(0xffffu << sh)) | (o.color << sh); dirty_c = true; }
    if (o.wrote_aux) {
      if (use_aw1) { aw1 = (aw1 & ~(0xffffu << h)) | (o.aux << h); } else { aw0 = (aw0 & ~(0xffffu << h)) | (o.aux << h); }
      dirty_a = true;
    }
  }
  // the even thread stores the pair's words: its half of the colour word and the odd one's, then the aux words (after
  // the colour word, so an aux buffer laid over the colour buffer wins, as the C writes do)
  pair_cw[li] = cw;
  pair_aw[li] = select(aw0, aw1, ai1 != ai0);
  pair_dirty[li] = select(0u, 1u, dirty_c) | select(0u, 2u, dirty_a);
  workgroupBarrier();
  if (k != 0) { return; }
  let odd_dirty = pair_dirty[li + 1u];
  if (dirty_c || (odd_dirty & 1u) != 0u) { vram[ci] = (cw & 0xffffu) | (pair_cw[li + 1u] & 0xffff0000u); }
  if (dirty_a || (odd_dirty & 2u) != 0u) {
    if (ai1 == ai0) {
      let m1 = 0xffffu << (ah1 * 16u);
      vram[ai0] = (aw0 & ~m1) | (pair_aw[li + 1u] & m1);
    } else {
      vram[ai0] = aw0;
      vram[ai1] = pair_aw[li + 1u];
    }
  }
}

`;var E=16777216,oe=Math.log2(S),x={MAP_READ:1,COPY_SRC:4,COPY_DST:8,UNIFORM:64,STORAGE:128},q=1,te=4,ne=512,re=64,le=1,fe=2,ce=3,de=4,xe=5,pe=6,he=7,be=4;function G(e,t){if(t<=e.length)return e;let r=new e.constructor(Math.max(t,e.length*2));return r.set(e),r}function ke(e){let t=[],r=-1;for(let s=0;s<=4096;s++){let i=s<4096&&(e[s>>5]>>>(s&31)&1)===1;if(i&&r<0)r=s;if(!i&&r>=0)t.push({offset:r<<12,bytes:s-r<<12}),r=-1}return t}function se(e,t){let r=e&j?t>>>0:(t&65535|4294901760)>>>0;return e*4294967296+r}var me=se(I,O);class C{device;pipeline;layout;module;pipelineLayout;pipelines=new Map;building=new Map;stateFeatures=I;stateFormats=O;specialize=!0;mirror;tables;consts;trisBuf=null;statesBuf=null;binsBuf=null;batchBuf=null;stagingBuf=null;bindGroup=null;slow=0;scratch=null;scratchGroup=null;tris=new Uint32Array(g*1024);triCount=0;states=new Uint32Array(k*64);stateCount=0;staging=new Uint8Array(1048576);stagingBytes=0;ops=[];binWords=new Uint32Array(65536);binCount=0;boxScratch=new Int32Array(4096);countScratch=new Int32Array(4096);open=null;readbackFree=[];usedSlots=new Set;state=-1;stateWords=null;stateKey="";stats={triangles:0,batches:0,submits:0,uploaded:0,uploadsAll:0,gpuMs:0,gpuMaxMs:0};queries;layouts=[];constructor(e,t,r,s,i=null,u=null){this.device=e,this.module=i,this.pipelineLayout=u,this.queries=s?e.createQuerySet({type:"timestamp",count:2*re}):null,this.layout=t,this.pipeline=r,this.mirror=e.createBuffer({size:E,usage:x.STORAGE|x.COPY_SRC|x.COPY_DST,label:"voodoo3 vram"}),this.tables=e.createBuffer({size:B*1024,usage:x.STORAGE|x.COPY_SRC|x.COPY_DST,label:"voodoo3 tables"}),this.consts=e.createBuffer({size:2052,usage:x.STORAGE|x.COPY_DST,label:"voodoo3 consts"});let a=new Uint32Array(513),l=new Float32Array(a.buffer,0,257);for(let n=0;n<=256;n++)l[n]=Math.log2(1+n/256);a.set(ye,257),e.queue.writeBuffer(this.consts,0,a)}static async create(){let e=globalThis.navigator?.gpu;if(!e)return null;let t=await e.requestAdapter({powerPreference:"high-performance"}),r=t?.info;if(!t||!r||r.isFallbackAdapter||/swiftshader/i.test(`${r.architecture} ${r.description}`))return null;let s=t.features.has("timestamp-query"),i=await t.requestDevice(s?{requiredFeatures:["timestamp-query"]}:void 0),u=(l,n)=>({binding:l,visibility:te,buffer:{type:n}}),a=i.createBindGroupLayout({label:"voodoo3",entries:[u(0,"storage"),u(1,"read-only-storage"),u(2,"read-only-storage"),u(3,"read-only-storage"),u(4,"read-only-storage"),{binding:5,visibility:te,buffer:{type:"uniform",hasDynamicOffset:!0,minBindingSize:U}},u(6,"read-only-storage")]});try{let l=i.createPipelineLayout({bindGroupLayouts:[a]}),n=i.createShaderModule({code:ee,label:"voodoo3"}),o=await i.createComputePipelineAsync({layout:l,compute:{module:n,entryPoint:"main"},label:"voodoo3"});return new C(i,a,o,s,n,l)}catch(l){return console.error(`voodoo3 gpu: the pipeline did not build: ${l instanceof Error?l.message:String(l)}`),i.destroy(),null}}get mirrorBuffer(){return this.mirror}consume(e,t){let r=null;for(let s=0;s<e.length;){let i=e[s],u=i&255,a=i>>>8;if(a===0||s+a>e.length)throw Error(`voodoo3 gpu: a broken record at word ${s}`);switch(u){case ce:this.takeState(e.subarray(s+1,s+a));break;case de:this.takeTable(e.subarray(s+1,s+a));break;case xe:this.takeUpload(e[s+1],new Uint8Array(e.buffer,e.byteOffset+(s+3<<2),e[s+2]));break;case pe:this.submit(),this.device.queue.writeBuffer(this.mirror,0,t.buffer,t.byteOffset,E),this.stats.uploaded+=E,this.stats.uploadsAll++;break;case le:case fe:this.takeItem(e,s+1,a-1);break;case he:r=e.slice(s+1,s+a);break;default:throw Error(`voodoo3 gpu: an unknown record ${u}`)}s+=a}return this.submit(),r}static key(e){return`${e[16]},${e[17]},${e[18]},${e[19]},${e[20]},${e[0]>>>17&1},${e[23]}`}takeState(e){let t=e.slice(0,k),r=C.key(t);if(this.open&&r!==this.open.key)this.close();this.stateWords=t,this.stateKey=r,this.stateFeatures=X(t),this.stateFormats=Z(t),this.state=-1}stateIndex(){if(this.state<0){if(!this.stateWords)throw Error("voodoo3 gpu: a triangle before any state");this.states=G(this.states,(this.stateCount+1)*k),this.states.set(this.stateWords,this.stateCount*k),this.state=this.stateCount++;for(let e of[this.stateWords[25],this.stateWords[26]])if(e)this.usedSlots.add(e%B)}return this.state}takeTable(e){let t=e[0]%B;if(this.usedSlots.has(t))this.submit();this.device.queue.writeBuffer(this.tables,t*1024,e.buffer,e.byteOffset+4,1024)}takeUpload(e,t){this.close(),this.staging=G(this.staging,this.stagingBytes+t.length),this.staging.set(t,this.stagingBytes),this.ops.push({kind:"copy",from:this.stagingBytes,to:e,bytes:t.length}),this.stagingBytes+=t.length,this.stats.uploaded+=t.length}takeItem(e,t,r){let s=this.stateIndex(),i=this.stateKey;if(this.open&&this.open.key!==i)this.close();if(!this.open){if(this.open={first:this.triCount,count:0,key:i,features:0,formats:0},this.layouts.length<16&&!this.layouts.includes(i))this.layouts.push(i)}let u=this.triCount*g,a=this.tris=G(this.tris,u+g),l=t+(r<g?r:g),n=t,o=u;for(;n+15<l;n+=16,o+=16)a[o]=e[n],a[o+1]=e[n+1],a[o+2]=e[n+2],a[o+3]=e[n+3],a[o+4]=e[n+4],a[o+5]=e[n+5],a[o+6]=e[n+6],a[o+7]=e[n+7],a[o+8]=e[n+8],a[o+9]=e[n+9],a[o+10]=e[n+10],a[o+11]=e[n+11],a[o+12]=e[n+12],a[o+13]=e[n+13],a[o+14]=e[n+14],a[o+15]=e[n+15];for(;n<l;n++,o++)a[o]=e[n];a[u+1]=s;let y=a[u];if(!(y&1))this.open.features|=this.stateFeatures|(y&4?Q:0),this.open.formats|=this.stateFormats;this.triCount++,this.open.count++,this.stats.triangles++}close(){if(this.open?.count)this.ops.push({kind:"batch",plan:this.open});this.open=null}sized(e,t,r,s){if(e&&e.size>=t)return e;return e?.destroy(),this.bindGroup=null,this.scratchGroup=null,this.device.createBuffer({size:Math.max(t,256)*2,usage:r,label:s})}plan(e){let t=this.tris,r=e.count,s=oe,i=this.boxScratch=G(this.boxScratch,r<<2),u=2147483647,a=-2147483648,l=2147483647,n=-2147483648;for(let c=0,h=e.first*g;c<r;c++,h+=g){let v=(t[h+75]|0)>>s,A=(t[h+76]|0)+1>>s,T=(t[h+77]|0)>>s,P=(t[h+78]|0)>>s,w=c<<2;if(i[w]=v,i[w+1]=A,i[w+2]=T,i[w+3]=P,v<u)u=v;if(A>a)a=A;if(T<l)l=T;if(P>n)n=P}let o=a-u+1,y=n-l+1,_=o+1,f=this.countScratch=G(this.countScratch,_*y);f.fill(0,0,_*y);let b=0;for(let c=0;c<r;c++){let h=c<<2,v=i[h]-u,A=i[h+1]-u,T=i[h+2]-l,P=i[h+3]-l;for(let w=T*_,W=P*_;w<=W;w+=_)f[w+v]++,f[w+A+1]--;b+=(A-v+1)*(P-T+1)}let m=this.binCount,d=this.binWords=G(this.binWords,m+(o*y<<1)+b),M=m+(o*y<<1),D=m;for(let c=0;c<y;c++){let h=0;for(let v=c*_,A=v+o;v<A;v++,D+=2)h+=f[v],d[D]=M,d[D+1]=h,f[v]=M,M+=h}this.binCount=M;for(let c=0;c<r;c++){let h=c<<2,v=i[h]-u,A=i[h+1]-u,T=i[h+2]-l,P=i[h+3]-l;for(let w=T*_,W=P*_;w<=W;w+=_){let p=w+v,H=w+A;for(;p+15<=H;p+=16)d[f[p]++]=c,d[f[p+1]++]=c,d[f[p+2]++]=c,d[f[p+3]++]=c,d[f[p+4]++]=c,d[f[p+5]++]=c,d[f[p+6]++]=c,d[f[p+7]++]=c,d[f[p+8]++]=c,d[f[p+9]++]=c,d[f[p+10]++]=c,d[f[p+11]++]=c,d[f[p+12]++]=c,d[f[p+13]++]=c,d[f[p+14]++]=c,d[f[p+15]++]=c;for(;p<=H;p++)d[f[p]++]=c}}let R=this.states.subarray(this.tris[e.first*g+1]*k),K=new Uint32Array(U/4);return K.set([e.first,m,o,y,u*S>>>0,l*S>>>0,R[0]>>>17&1,R[23],R[16],R[17],R[18],R[19],R[20]&1,R[20]>>>1&1]),K}dryRuns(e,t){let r=this.device;if(!this.scratch)this.scratch=r.createBuffer({size:E,usage:x.STORAGE|x.COPY_DST,label:"voodoo3 scratch"}),this.scratchGroup=null;if(!this.scratchGroup)this.scratchGroup=r.createBindGroup({layout:this.layout,entries:[{binding:0,resource:{buffer:this.scratch}},{binding:1,resource:{buffer:this.trisBuf}},{binding:2,resource:{buffer:this.statesBuf}},{binding:3,resource:{buffer:this.tables}},{binding:4,resource:{buffer:this.binsBuf}},{binding:5,resource:{buffer:this.batchBuf,size:U}},{binding:6,resource:{buffer:this.consts}}]});for(let s=0;s<this.slow;s++){e.copyBufferToBuffer(this.mirror,0,this.scratch,0,E);let i=null,u=0,a=null;for(let l of this.ops){if(l.kind==="copy"){i?.end(),i=null,e.copyBufferToBuffer(this.stagingBuf,l.from,this.scratch,l.to,l.bytes);continue}if(!i)i=e.beginComputePass({label:"voodoo3 dry"}),a=null;let n=this.pipelineFor(l.plan.features,l.plan.formats);if(n!==a)i.setPipeline(n),a=n;let o=t[u++];i.setBindGroup(0,this.scratchGroup,[o.offset]),i.dispatchWorkgroups(o.x,o.y)}i?.end()}}submit(){if(this.close(),!this.ops.length){this.reset();return}let e=this.device,t=[];this.binCount=0;let r=[];for(let f of this.ops){if(f.kind!=="batch")continue;let b=this.plan(f.plan);r.push({offset:t.length*U,x:b[2]*(S>>3),y:b[3]*(S>>3)}),t.push(b)}let s=x.STORAGE|x.COPY_DST;if(this.trisBuf=this.sized(this.trisBuf,this.triCount*g*4,s,"voodoo3 tris"),this.statesBuf=this.sized(this.statesBuf,this.stateCount*k*4,s,"voodoo3 states"),this.binsBuf=this.sized(this.binsBuf,this.binCount*4,s,"voodoo3 bins"),this.batchBuf=this.sized(this.batchBuf,t.length*U,x.UNIFORM|x.COPY_DST,"voodoo3 batches"),this.stagingBytes)this.stagingBuf=this.sized(this.stagingBuf,this.stagingBytes,x.COPY_SRC|x.COPY_DST,"voodoo3 staging");if(!this.bindGroup)this.bindGroup=e.createBindGroup({layout:this.layout,entries:[{binding:0,resource:{buffer:this.mirror}},{binding:1,resource:{buffer:this.trisBuf}},{binding:2,resource:{buffer:this.statesBuf}},{binding:3,resource:{buffer:this.tables}},{binding:4,resource:{buffer:this.binsBuf}},{binding:5,resource:{buffer:this.batchBuf,size:U}},{binding:6,resource:{buffer:this.consts}}]});if(this.triCount)e.queue.writeBuffer(this.trisBuf,0,this.tris.buffer,0,this.triCount*g*4);if(this.stateCount)e.queue.writeBuffer(this.statesBuf,0,this.states.buffer,0,this.stateCount*k*4);if(this.binCount)e.queue.writeBuffer(this.binsBuf,0,this.binWords.buffer,0,this.binCount*4);if(t.length){let f=new Uint32Array(t.length*U/4);t.forEach((b,m)=>f.set(b,m*U/4)),e.queue.writeBuffer(this.batchBuf,0,f)}if(this.stagingBytes)e.queue.writeBuffer(this.stagingBuf,0,this.staging.buffer,0,this.stagingBytes+3&-4);let i=e.createCommandEncoder({label:"voodoo3"});if(this.slow>0)this.dryRuns(i,r);let u=null,a=0,l=0,n=null,o=this.queries&&this.ops.reduce((f,b,m)=>f+(b.kind==="batch"&&(m===0||this.ops[m-1].kind==="copy")?1:0),0)<=re?this.queries:null;for(let f of this.ops){if(f.kind==="copy"){u?.end(),u=null,i.copyBufferToBuffer(this.stagingBuf,f.from,this.mirror,f.to,f.bytes);continue}if(!u)u=i.beginComputePass({label:"voodoo3",...o?{timestampWrites:{querySet:o,beginningOfPassWriteIndex:2*l,endOfPassWriteIndex:2*l+1}}:{}}),l++,n=null;let b=this.pipelineFor(f.plan.features,f.plan.formats);if(b!==n)u.setPipeline(b),n=b;let m=r[a++];u.setBindGroup(0,this.bindGroup,[m.offset]),u.dispatchWorkgroups(m.x,m.y),this.stats.batches++}u?.end();let y=null,_=null;if(o&&l)_=e.createBuffer({size:16*l,usage:ne|x.COPY_SRC}),y=e.createBuffer({size:16*l,usage:x.MAP_READ|x.COPY_DST}),i.resolveQuerySet(o,0,2*l,_,0),i.copyBufferToBuffer(_,0,y,0,16*l);if(e.queue.submit([i.finish()]),_?.destroy(),y){let f=y;f.mapAsync(q).then(()=>{let b=new BigUint64Array(f.getMappedRange()),m=0;for(let d=0;d<b.length;d+=2)m+=Number(b[d+1]-b[d]);this.stats.gpuMs+=m/1e6,this.stats.gpuMaxMs=Math.max(this.stats.gpuMaxMs,m/1e6),f.destroy()},()=>f.destroy())}this.stats.submits++,this.reset()}pipelineFor(e,t){let r=se(e,t);if(r===me||!this.specialize||!this.module||!this.pipelineLayout)return this.pipeline;let s=this.pipelines.get(r);if(s)return s;return this.build(r),this.pipeline}build(e){let t=this.building.get(e);if(t)return t;if(!this.module||!this.pipelineLayout)return Promise.resolve();let r=Math.floor(e/4294967296),s=e%4294967296,i=this.device.createComputePipelineAsync({layout:this.pipelineLayout,compute:{module:this.module,entryPoint:"main",constants:J(r,s)},label:`voodoo3 features ${r} formats ${s.toString(16)}`}).then((u)=>{this.pipelines.set(e,u)},(u)=>{console.error(`voodoo3 gpu: the pipeline of features ${r} and formats ${s.toString(16)} did not build: ${u instanceof Error?u.message:String(u)}`)});return this.building.set(e,i),i}async pipelinesBuilt(){await Promise.all(this.building.values())}reset(){this.ops=[],this.triCount=0,this.stateCount=0,this.state=-1,this.stagingBytes=0,this.usedSlots.clear()}async snapshot(){let e=this.stateWords?.slice()??null,t=B*1024,r=this.device.createBuffer({size:t+E,usage:x.MAP_READ|x.COPY_DST,label:"voodoo3 snapshot"}),s=this.device.createCommandEncoder({label:"voodoo3 snapshot"});s.copyBufferToBuffer(this.tables,0,r,0,t),s.copyBufferToBuffer(this.mirror,0,r,t,E),this.device.queue.submit([s.finish()]),await r.mapAsync(q);let i=new Uint8Array(r.getMappedRange()).slice();return r.unmap(),r.destroy(),{state:e,tables:new Uint32Array(i.buffer,0,t>>>2),mirror:i.subarray(t)}}async readback(e){let t=await this.readbackMapped(e),r=t.bytes.slice();return t.release(),r}async readbackMapped(e){let t=e.reduce((o,y)=>o+y.bytes,0);if(!t)return{bytes:new Uint8Array(0),release(){}};let r=t+3&-4,s=this.readbackFree,i=s.findIndex((o)=>o.size>=r&&o.size<=r*2),u=i>=0?s.splice(i,1)[0]:this.device.createBuffer({size:r,usage:x.MAP_READ|x.COPY_DST,label:"voodoo3 readback"}),a=this.device.createCommandEncoder({label:"voodoo3 readback"}),l=0;for(let o of e)a.copyBufferToBuffer(this.mirror,o.offset,u,l,o.bytes),l+=o.bytes;this.device.queue.submit([a.finish()]);try{await u.mapAsync(q,0,r)}catch(o){throw u.destroy(),o}let n=!1;return{bytes:new Uint8Array(u.getMappedRange(0,r),0,t),release:()=>{if(n)return;if(n=!0,u.unmap(),s.length<be)s.push(u);else u.destroy()}}}rewrite(e,t){this.submit();for(let r of e)this.device.queue.writeBuffer(this.mirror,r.offset,t.buffer,t.byteOffset+r.offset,r.bytes)}rewriteRuns(e,t){this.submit();let r=0;for(let s of e)this.device.queue.writeBuffer(this.mirror,s.offset,t.buffer,t.byteOffset+r,s.bytes),r+=s.bytes}}var ye=[0,1,2,4,5,7,8,9,11,12,14,15,16,18,19,21,22,23,25,26,27,29,30,31,33,34,35,37,38,39,40,42,43,44,46,47,48,49,51,52,53,54,56,57,58,59,61,62,63,64,65,67,68,69,70,71,73,74,75,76,77,78,80,81,82,83,84,85,87,88,89,90,91,92,93,94,96,97,98,99,100,101,102,103,104,105,106,108,109,110,111,112,113,114,115,116,117,118,119,120,121,122,123,124,125,126,127,128,129,131,132,133,134,135,136,137,138,139,140,140,141,142,143,144,145,146,147,148,149,150,151,152,153,154,155,156,157,158,159,160,161,162,162,163,164,165,166,167,168,169,170,171,172,173,173,174,175,176,177,178,179,180,181,181,182,183,184,185,186,187,188,188,189,190,191,192,193,194,194,195,196,197,198,199,200,200,201,202,203,204,205,205,206,207,208,209,209,210,211,212,213,214,214,215,216,217,218,218,219,220,221,222,222,223,224,225,225,226,227,228,229,229,230,231,232,232,233,234,235,235,236,237,238,239,239,240,241,242,242,243,244,245,245,246,247,247,248,249,250,250,251,252,253,253,254,255];class N{device;module;layout;body;bindGroup;pipelines=new Map;constructor(e,t){this.device=e,this.module=e.createShaderModule({code:`
@group(0) @binding(0) var<storage, read> vram: array<u32>;
@group(0) @binding(1) var<storage, read> present: array<u32>;

@vertex fn vertex(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  let p = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
  return vec4f(p * 2.0 - 1.0, 0.0, 1.0);
}

// a byte of display memory, its address wrapping at 16 MiB
fn byte_at(address: u32) -> u32 {
  let a = address & 0xffffffu;
  return (vram[a >> 2u] >> ((a & 3u) * 8u)) & 0xffu;
}

// byte b of a line at address, as voodoo3_gather_line reads it: contiguous, or in tiles of 128 bytes 4096 apart
fn line_byte(address: u32, b: u32, tiled: bool) -> u32 {
  if (tiled) {
    return byte_at(address + (b >> 7u) * 4096u + (b & 127u));
  }
  return byte_at(address + b);
}

// the first byte of line y of a buffer at start, stride bytes a line or, tiled, stride tiles a row of tiles
fn line_address(start: u32, stride: u32, y: u32, tiled: bool) -> u32 {
  if (tiled) {
    return start + (y & 31u) * 128u + (y >> 5u) * stride * 4096u;
  }
  return start + y * stride;
}

fn clut(i: u32) -> u32 {
  return present[23u + i];
}

// an RGB565 pixel widened with its top bits repeated below, then through the CLUT unless flags bypass it
fn rgb565(v: u32, flags: u32) -> u32 {
  var r = (v >> 11u) & 0x1fu;
  var g = (v >> 5u) & 0x3fu;
  var b = v & 0x1fu;
  r = (r << 3u) | (r >> 2u);
  g = (g << 2u) | (g >> 4u);
  b = (b << 3u) | (b >> 2u);
  if ((flags & 4u) == 0u) {
    let half = select(0u, 256u, (flags & 8u) != 0u);
    r = (clut(half + r) >> 16u) & 0xffu;
    g = (clut(half + g) >> 8u) & 0xffu;
    b = clut(half + b) & 0xffu;
  }
  return (r << 16u) | (g << 8u) | b;
}

fn desktop(x: u32, y: u32) -> u32 {
  let flags = present[7u];
  let tiled = (flags & 1u) != 0u;
  let address = line_address(present[5u], present[6u], y >> ((flags >> 1u) & 1u), tiled);
  switch present[4u] {
    case 0u: {
      return clut(select(0u, 256u, (flags & 8u) != 0u) + line_byte(address, x, tiled));
    }
    case 1u: {
      return rgb565(line_byte(address, 2u * x, tiled) | (line_byte(address, 2u * x + 1u, tiled) << 8u), flags);
    }
    case 2u: {
      return (line_byte(address, 3u * x + 2u, tiled) << 16u) | (line_byte(address, 3u * x + 1u, tiled) << 8u) |
             line_byte(address, 3u * x, tiled);
    }
    default: {
      return (line_byte(address, 4u * x + 2u, tiled) << 16u) | (line_byte(address, 4u * x + 1u, tiled) << 8u) |
             line_byte(address, 4u * x, tiled);
    }
  }
}

@fragment fn fragment(@builtin(position) position: vec4f) -> @location(0) vec4f {
  let x = u32(position.x);
  let y = u32(position.y);
  var d = desktop(x, y);
  if (present[8u] != 0u && x >= present[9u] && x <= present[11u] && y >= present[10u] && y <= present[12u]) {
    let flags = present[15u];
    let tiled = (flags & 1u) != 0u;
    let address = line_address(present[13u], present[14u], y - present[10u], tiled);
    let b = 2u * (x - present[9u]);
    d = rgb565(line_byte(address, b, tiled) | (line_byte(address, b + 1u, tiled) << 8u), flags);
  }
  let cx = i32(x) - bitcast<i32>(present[17u]);
  let cy = i32(y) - bitcast<i32>(present[18u]);
  if (present[16u] != 0u && cx >= 0 && cx < 64 && cy >= 0 && cy < 64) {
    let pattern = present[19u] + u32(cy) * 16u + (u32(cx) >> 3u);
    let bit = 0x80u >> (u32(cx) & 7u);
    let p0 = (byte_at(pattern) & bit) != 0u;
    let p1 = (byte_at(pattern + 8u) & bit) != 0u;
    let colour = select(present[20u], present[21u], p1);
    if (present[22u] != 0u) {
      if (p0) {
        d = colour;
      }
    } else if (!p0) {
      d = colour;
    } else if (p1) {
      d = d ^ 0xffffffu;
    }
  }
  return vec4f(f32((d >> 16u) & 0xffu), f32((d >> 8u) & 0xffu), f32(d & 0xffu), 255.0) / 255.0;
}
`,label:"voodoo3 present"});let r=(s)=>({binding:s,visibility:2,buffer:{type:"read-only-storage"}});this.layout=e.createBindGroupLayout({label:"voodoo3 present",entries:[r(0),r(1)]}),this.body=e.createBuffer({size:2140,usage:136,label:"voodoo3 present"}),this.bindGroup=e.createBindGroup({layout:this.layout,entries:[{binding:0,resource:{buffer:t}},{binding:1,resource:{buffer:this.body}}]})}pipeline(e){let t=this.pipelines.get(e);if(!t)t=this.device.createRenderPipeline({label:"voodoo3 present",layout:this.device.createPipelineLayout({bindGroupLayouts:[this.layout]}),vertex:{module:this.module,entryPoint:"vertex"},fragment:{module:this.module,entryPoint:"fragment",targets:[{format:e}]}}),this.pipelines.set(e,t);return t}draw(e,t,r){if(e.length<535)throw Error(`voodoo3 present: ${e.length} words, 535 needed`);this.device.queue.writeBuffer(this.body,0,e.buffer,e.byteOffset,2140);let s=this.device.createCommandEncoder({label:"voodoo3 present"}),i=s.beginRenderPass({label:"voodoo3 present",colorAttachments:[{view:t,loadOp:"clear",storeOp:"store",clearValue:{r:0,g:0,b:0,a:1}}]});i.setPipeline(this.pipeline(r)),i.setBindGroup(0,this.bindGroup),i.draw(3),i.end(),this.device.queue.submit([s.finish()])}}var ie=16777216,_e=1347564374;var ve=6;function we(e){let t=e.state??new Uint32Array(0),r=e.takes.reduce((a,l)=>a+l.length,0),s=new Uint8Array(16+t.length*4+B*1024+ie+e.takes.length*4+r*4),i=new Uint32Array(s.buffer);i.set([_e,1,t.length,e.takes.length]);let u=4;i.set(t,u),u+=t.length,i.set(e.tables,u),u+=B*256,s.set(e.mirror,u*4),u+=ie/4,i.set(e.takes.map((a)=>a.length),u),u+=e.takes.length;for(let a of e.takes)i.set(a,u),u+=a.length;return s}class Y{after;limit;done;resolve;reject;snapshot=null;takes=[];words=0;finished=!1;constructor(e,t){this.after=e;this.limit=t;this.done=new Promise((r,s)=>{this.resolve=r,this.reject=s})}take(e,t,r){if(this.finished)return;if(!this.snapshot){if(t<this.after)return;this.snapshot=r()}for(let s=0;s<e.length;){let i=e[s],u=i>>>8;if(!u)break;if((i&255)===ve){this.finish();return}s+=u}if(this.takes.push(e.slice()),this.words+=e.length,this.words>=this.limit)this.finish()}finish(){if(this.finished)return;if(this.finished=!0,!this.snapshot){this.reject(Error("the recording did not start: fewer items drawn than asked"));return}this.snapshot.then((e)=>this.resolve(we({...e,takes:this.takes})),this.reject)}}var ge=2;function Ae(){return performance.timeOrigin+performance.now()}var Ue=new Uint8Array(0);function F(e){return e instanceof Error?e.message:String(e)}class V{gpu;emit;local;screen=null;screenContext=null;screenFormat="bgra8unorm";presenter=null;presentTimes=[];takes=0;dropped=null;droppedAt=0;pictures=0;recorder=null;broken="";memory;constructor(e,t,r,s=null){this.gpu=e,this.emit=t,this.local=r,this.memory=s}handle(e){if(this.broken){if(e.t==="sync")this.emit({t:"synced",gen:e.gen,bytes:null,error:this.broken});if(e.t==="lent")this.giveBack(e.flag);return}try{switch(e.t){case"take":this.take(e.take,e.words,e.capture,e.swaps,e.doneAt);break;case"lent":this.lent(e.take,e.at,e.count,e.flag,e.capture,e.swaps,e.doneAt);break;case"sync":this.sync(e.gen,e.runs);break;case"rewrite":this.gpu.rewriteRuns(e.runs,e.bytes);break;case"record":this.record(e.id,e.after,e.words);break;case"stopRecording":this.recorder?.finish(),this.recorder=null;break}}catch(t){this.broken=F(t),this.emit({t:"broken",error:this.broken})}}stats(){return{...this.gpu.stats,pictures:this.pictures,layouts:this.gpu.layouts.join(" | ")}}take(e,t,r,s=0,i=0){if(this.recorder){if(this.recorder.take(t,this.gpu.stats.triangles,()=>this.gpu.snapshot()),this.recorder.finished)this.recorder=null}let u=this.gpu.consume(t,r??Ue);if(this.takes++,u)this.present(u,this.takes);this.gpu.device.queue.onSubmittedWorkDone().then(()=>{if(i&&this.memory)Atomics.store(new Int32Array(this.memory.buffer,i,1),0,s);this.emit({t:"done",take:e,stats:this.stats()})})}lent(e,t,r,s,i,u=0,a=0){if(!this.memory)throw Error("voodoo3 gpu: a lent take without the module's memory");try{this.take(e,new Uint32Array(this.memory.buffer,t,r),i,u,a)}finally{this.giveBack(s)}}giveBack(e){if(this.memory)Atomics.store(new Int32Array(this.memory.buffer,e,1),0,0)}present(e,t){let[,,r,s]=e;if(!r||!s)return;if(this.presentTimes.length>=ge){this.dropped=e,this.droppedAt=t,this.emit({t:"presentDropped"});return}if(this.dropped=null,!this.screen){if(this.screen=new OffscreenCanvas(r,s),this.screenContext=this.screen.getContext("webgpu"),!this.screenContext)throw Error("no WebGPU context for the screen");this.screenFormat=navigator.gpu.getPreferredCanvasFormat(),this.screenContext.configure({device:this.gpu.device,format:this.screenFormat,alphaMode:"opaque"}),this.presenter=new N(this.gpu.device,this.gpu.mirrorBuffer)}if(this.screen.width!==r||this.screen.height!==s)this.screen.width=r,this.screen.height=s;this.presenter.draw(e,this.screenContext.getCurrentTexture().createView(),this.screenFormat);let i=this.screen.transferToImageBitmap();this.pictures++,this.presentTimes.push(Ae()),this.emit({t:"present",body:e,picture:i,oldest:this.presentTimes[0],take:t},[i]),this.gpu.device.queue.onSubmittedWorkDone().then(()=>this.presentDone())}presentDone(){if(this.presentTimes.shift(),this.dropped&&this.droppedAt===this.takes&&!this.broken){let e=this.dropped;try{this.present(e,this.droppedAt)}catch(t){this.broken=F(t),this.emit({t:"broken",error:this.broken});return}}this.emit({t:"presentDone",oldest:this.presentTimes[0]??0})}sync(e,t){this.gpu.readbackMapped(t).then((r)=>{if(this.local){this.emit({t:"synced",gen:e,bytes:r.bytes,error:"",release:()=>r.release()});return}let s=r.bytes.slice();r.release(),this.emit({t:"synced",gen:e,bytes:s,error:""},[s.buffer])},(r)=>this.emit({t:"synced",gen:e,bytes:null,error:F(r)}))}record(e,t,r){this.recorder?.finish(),(this.recorder=new Y(t,r)).done.then((i)=>this.emit({t:"recorded",id:e,bytes:i,error:""},[i.buffer]),(i)=>this.emit({t:"recorded",id:e,bytes:null,error:F(i)}))}}var ue=self,z=null,ae=[];function L(e,t=[]){ue.postMessage(e,t)}async function Re(e,t){try{let r=await C.create();if(!r){L({t:"ready",ok:!1,error:"no WebGPU hardware adapter in the worker"});return}r.slow=t,z=new V(r,L,!1,e),L({t:"ready",ok:!0,error:""});for(let s of ae.splice(0))z.handle(s)}catch(r){L({t:"ready",ok:!1,error:r instanceof Error?r.message:String(r)})}}ue.onmessage=(e)=>{let t=e.data;if(t.t==="init")Re(t.memory??null,t.slow??0);else if(z)z.handle(t);else ae.push(t)};

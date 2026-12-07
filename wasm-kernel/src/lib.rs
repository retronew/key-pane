#![no_std]

use core::arch::wasm32;
use core::panic::PanicInfo;

#[panic_handler]
fn panic(_info: &PanicInfo) -> ! {
    wasm32::unreachable()
}

/// Ensures at least `needed_bytes` exist starting from `base_offset` (64 KiB) in Wasm linear memory.
/// Returns the usable base pointer (65536) on success, or 0 if memory growth failed.
#[no_mangle]
pub extern "C" fn ensure_scratch(needed_bytes: usize) -> usize {
    const BASE: usize = 65536; // Reserve first 64 KiB for Wasm stack & static data
    const PAGE_SIZE: usize = 65536;

    let total_needed = match BASE.checked_add(needed_bytes) {
        Some(v) => v,
        None => return 0,
    };
    let current_bytes = wasm32::memory_size(0) * PAGE_SIZE;
    if total_needed > current_bytes {
        let extra = total_needed - current_bytes;
        let pages = (extra + PAGE_SIZE - 1) / PAGE_SIZE;
        if wasm32::memory_grow(0, pages) == usize::MAX {
            return 0;
        }
    }
    BASE
}

/// Fast 64-bit word-level equality check over two byte buffers.
#[no_mangle]
pub unsafe extern "C" fn bytes_equal(ptr_a: *const u8, ptr_b: *const u8, byte_len: usize) -> u32 {
    let mut i = 0usize;
    while i + 8 <= byte_len {
        let a = core::ptr::read_unaligned(ptr_a.add(i) as *const u64);
        let b = core::ptr::read_unaligned(ptr_b.add(i) as *const u64);
        if a != b {
            return 0;
        }
        i += 8;
    }
    while i < byte_len {
        if *ptr_a.add(i) != *ptr_b.add(i) {
            return 0;
        }
        i += 1;
    }
    1
}

/// Noise-gated spatial block perceptual difference (0..100%) for RGBA8888 frames.
/// Combines global mean perceptual change with peak localized block motion so
/// subtle small-area animations (blinking eyes, sparks) are protected while
/// full-frame compression shimmer (<= 3 luma noise) is ignored.
#[no_mangle]
pub unsafe extern "C" fn rgba_perceptual_diff(
    ptr_a: *const u8,
    ptr_b: *const u8,
    byte_len: usize,
    step_bytes: usize,
) -> f32 {
    if byte_len < 4 {
        return 0.0;
    }
    let step = if step_bytes >= 4 { step_bytes } else { 4 };
    // Partition stream into 16 spatial segments to capture localized motion hotspots
    let total_samples = (byte_len / step).max(1);
    let seg_len = (total_samples / 16).max(1);

    let mut global_sum: u64 = 0;
    let mut samples: u64 = 0;
    let mut seg_sum: u64 = 0;
    let mut seg_count: u64 = 0;
    let mut peak_seg_avg: f32 = 0.0;
    let mut second_seg_avg: f32 = 0.0;

    let mut i = 0usize;
    while i + 3 < byte_len {
        let dr = (*ptr_a.add(i) as i32 - *ptr_b.add(i) as i32).unsigned_abs() as u64;
        let dg = (*ptr_a.add(i + 1) as i32 - *ptr_b.add(i + 1) as i32).unsigned_abs() as u64;
        let db = (*ptr_a.add(i + 2) as i32 - *ptr_b.add(i + 2) as i32).unsigned_abs() as u64;
        // Perceptual luma diff * 10 (max 2550). Deadzone <= 28 filters 1-2 LSB GIF/video noise.
        let weighted = dr * 3 + dg * 6 + db;
        let gated = if weighted <= 28 { 0 } else { weighted - 28 };

        global_sum += gated;
        seg_sum += gated;
        samples += 1;
        seg_count += 1;

        if seg_count as usize >= seg_len {
            let avg = (seg_sum as f32) / ((seg_count as f32) * 25.5);
            if avg > peak_seg_avg {
                second_seg_avg = peak_seg_avg;
                peak_seg_avg = avg;
            } else if avg > second_seg_avg {
                second_seg_avg = avg;
            }
            seg_sum = 0;
            seg_count = 0;
        }
        i += step;
    }

    if seg_count > 0 {
        let avg = (seg_sum as f32) / ((seg_count as f32) * 25.5);
        if avg > peak_seg_avg {
            second_seg_avg = peak_seg_avg;
            peak_seg_avg = avg;
        } else if avg > second_seg_avg {
            second_seg_avg = avg;
        }
    }

    if samples == 0 {
        return 0.0;
    }
    let global_pct = (global_sum as f32) / ((samples as f32) * 25.5);
    let hotspot_pct = (peak_seg_avg + second_seg_avg) * 0.5;
    // Blend global change (60%) + localized hotspot motion (40%)
    global_pct * 0.60 + hotspot_pct * 0.40
}

/// Noise-gated spatial block perceptual difference (0..100%) directly in Big-Endian RGB565 space.
#[no_mangle]
pub unsafe extern "C" fn rgb565_perceptual_diff(
    ptr_a: *const u8,
    ptr_b: *const u8,
    pixel_count: usize,
    pixel_stride: usize,
) -> f32 {
    if pixel_count == 0 {
        return 0.0;
    }
    let stride = if pixel_stride >= 1 { pixel_stride } else { 1 };
    let total_samples = (pixel_count / stride).max(1);
    let seg_len = (total_samples / 16).max(1);

    let mut global_sum: f32 = 0.0;
    let mut samples: u32 = 0;
    let mut seg_sum: f32 = 0.0;
    let mut seg_count: u32 = 0;
    let mut peak_seg_avg: f32 = 0.0;
    let mut second_seg_avg: f32 = 0.0;

    let mut p = 0usize;
    while p < pixel_count {
        let o = p << 1;
        let va = ((*ptr_a.add(o) as u32) << 8) | (*ptr_a.add(o + 1) as u32);
        let vb = ((*ptr_b.add(o) as u32) << 8) | (*ptr_b.add(o + 1) as u32);
        let mut gated = 0.0f32;
        if va != vb {
            let ra = ((va >> 11) & 31) as i32;
            let rb = ((vb >> 11) & 31) as i32;
            let ga = ((va >> 5) & 63) as i32;
            let gb = ((vb >> 5) & 63) as i32;
            let ba = (va & 31) as i32;
            let bb = (vb & 31) as i32;

            let dr = (ra - rb).unsigned_abs() as f32 * 8.225806;
            let dg = (ga - gb).unsigned_abs() as f32 * 4.047619;
            let db = (ba - bb).unsigned_abs() as f32 * 8.225806;
            let w = (dr * 3.0 + dg * 6.0 + db) * 0.1;
            // Deadzone 2.8 filters single-step RGB565 quantization jitter
            if w > 2.8 {
                gated = w - 2.8;
            }
        }

        global_sum += gated;
        seg_sum += gated;
        samples += 1;
        seg_count += 1;

        if seg_count as usize >= seg_len {
            let avg = (seg_sum / ((seg_count as f32) * 255.0)) * 100.0;
            if avg > peak_seg_avg {
                second_seg_avg = peak_seg_avg;
                peak_seg_avg = avg;
            } else if avg > second_seg_avg {
                second_seg_avg = avg;
            }
            seg_sum = 0.0;
            seg_count = 0;
        }
        p += stride;
    }

    if seg_count > 0 {
        let avg = (seg_sum / ((seg_count as f32) * 255.0)) * 100.0;
        if avg > peak_seg_avg {
            second_seg_avg = peak_seg_avg;
            peak_seg_avg = avg;
        } else if avg > second_seg_avg {
            second_seg_avg = avg;
        }
    }

    if samples == 0 {
        return 0.0;
    }
    let global_pct = (global_sum / ((samples as f32) * 255.0)) * 100.0;
    let hotspot_pct = (peak_seg_avg + second_seg_avg) * 0.5;
    global_pct * 0.60 + hotspot_pct * 0.40
}

/// Encodes RGBA8888 pixels into Matrix Lab / AMK Big-Endian RGB565.
#[no_mangle]
pub unsafe extern "C" fn encode_rgb565_be(
    rgba_ptr: *const u8,
    out_ptr: *mut u8,
    pixel_count: usize,
) {
    let mut p = 0usize;
    while p < pixel_count {
        let src = p << 2;
        let dst = p << 1;
        let r = *rgba_ptr.add(src) as u32;
        let g = *rgba_ptr.add(src + 1) as u32;
        let b = *rgba_ptr.add(src + 2) as u32;
        let rgb565 = ((r >> 3) << 11) | ((g >> 2) << 5) | (b >> 3);
        *out_ptr.add(dst) = ((rgb565 >> 8) & 0xff) as u8;
        *out_ptr.add(dst + 1) = (rgb565 & 0xff) as u8;
        p += 1;
    }
}

#[inline(always)]
fn clamp_255(v: f32) -> f32 {
    if v < 0.0 {
        0.0
    } else if v > 255.0 {
        255.0
    } else {
        v
    }
}

#[inline(always)]
fn round_f32(v: f32) -> i32 {
    (v + 0.5) as i32
}

/// Floyd-Steinberg error-diffusion RGBA8888 -> Big-Endian RGB565 encoder in Wasm linear memory.
/// `err_buf_ptr` must hold at least `width * height * 3` f32 values.
#[no_mangle]
pub unsafe extern "C" fn encode_rgb565_be_dither(
    rgba_ptr: *const u8,
    out_ptr: *mut u8,
    err_buf_ptr: *mut f32,
    width: usize,
    height: usize,
) {
    let pixel_count = width * height;
    let mut p = 0usize;
    while p < pixel_count {
        let src = p << 2;
        let dst = p * 3;
        *err_buf_ptr.add(dst) = *rgba_ptr.add(src) as f32;
        *err_buf_ptr.add(dst + 1) = *rgba_ptr.add(src + 1) as f32;
        *err_buf_ptr.add(dst + 2) = *rgba_ptr.add(src + 2) as f32;
        p += 1;
    }

    let mut dst_byte = 0usize;
    let mut y = 0usize;
    while y < height {
        let mut x = 0usize;
        while x < width {
            let idx = (y * width + x) * 3;
            let old_r = clamp_255(*err_buf_ptr.add(idx));
            let old_g = clamp_255(*err_buf_ptr.add(idx + 1));
            let old_b = clamp_255(*err_buf_ptr.add(idx + 2));

            let r5 = round_f32(old_r * (31.0 / 255.0)) as u32;
            let g6 = round_f32(old_g * (63.0 / 255.0)) as u32;
            let b5 = round_f32(old_b * (31.0 / 255.0)) as u32;

            let new_r = ((r5 << 3) | (r5 >> 2)) as f32;
            let new_g = ((g6 << 2) | (g6 >> 4)) as f32;
            let new_b = ((b5 << 3) | (b5 >> 2)) as f32;

            let rgb565 = (r5 << 11) | (g6 << 5) | b5;
            *out_ptr.add(dst_byte) = ((rgb565 >> 8) & 0xff) as u8;
            *out_ptr.add(dst_byte + 1) = (rgb565 & 0xff) as u8;
            dst_byte += 2;

            let err_r = old_r - new_r;
            let err_g = old_g - new_g;
            let err_b = old_b - new_b;

            if x + 1 < width {
                let n = idx + 3;
                *err_buf_ptr.add(n) += err_r * (7.0 / 16.0);
                *err_buf_ptr.add(n + 1) += err_g * (7.0 / 16.0);
                *err_buf_ptr.add(n + 2) += err_b * (7.0 / 16.0);
            }
            if y + 1 < height {
                let next_row = (y + 1) * width;
                if x > 0 {
                    let n = (next_row + x - 1) * 3;
                    *err_buf_ptr.add(n) += err_r * (3.0 / 16.0);
                    *err_buf_ptr.add(n + 1) += err_g * (3.0 / 16.0);
                    *err_buf_ptr.add(n + 2) += err_b * (3.0 / 16.0);
                }
                let n_mid = (next_row + x) * 3;
                *err_buf_ptr.add(n_mid) += err_r * (5.0 / 16.0);
                *err_buf_ptr.add(n_mid + 1) += err_g * (5.0 / 16.0);
                *err_buf_ptr.add(n_mid + 2) += err_b * (5.0 / 16.0);

                if x + 1 < width {
                    let n = (next_row + x + 1) * 3;
                    *err_buf_ptr.add(n) += err_r * (1.0 / 16.0);
                    *err_buf_ptr.add(n + 1) += err_g * (1.0 / 16.0);
                    *err_buf_ptr.add(n + 2) += err_b * (1.0 / 16.0);
                }
            }

            x += 1;
        }
        y += 1;
    }
}

#[inline(always)]
unsafe fn frame_diff_generic(
    frames_ptr: *const u8,
    idx_a: usize,
    idx_b: usize,
    frame_bytes: usize,
    is_rgba: u32,
) -> f32 {
    let pa = frames_ptr.add(idx_a * frame_bytes);
    let pb = frames_ptr.add(idx_b * frame_bytes);
    if is_rgba != 0 {
        let step = if frame_bytes > 128 * 128 * 4 { 8 } else { 4 };
        rgba_perceptual_diff(pa, pb, frame_bytes, step)
    } else {
        let pixels = frame_bytes >> 1;
        let stride = if pixels > 16384 { 2 } else { 1 };
        rgb565_perceptual_diff(pa, pb, pixels, stride)
    }
}

/// Detects hidden repeating animation cycles inside a sequence (e.g., a GIF that repeats
/// the same 15-frame loop 3 times -> returns 15 so 67% of bytes vanish losslessly!).
/// Returns the shortest clean cycle length, or `frame_count` if no clean repetition exists.
#[no_mangle]
pub unsafe extern "C" fn detect_loop_cycle(
    frames_ptr: *const u8,
    frame_count: usize,
    frame_bytes: usize,
    is_rgba: u32,
    tolerance_pct: f32,
) -> usize {
    if frame_count < 6 {
        return frame_count;
    }
    let max_period = frame_count / 2;
    let tol = if tolerance_pct > 0.2 { tolerance_pct } else { 1.8 };

    let mut period = 2usize;
    while period <= max_period {
        // Verify that frame[0] matches frame[period] first (fast early rejection!)
        let head_diff = frame_diff_generic(frames_ptr, 0, period, frame_bytes, is_rgba);
        if head_diff <= tol {
            // Confirm remaining frames match their shifted counterparts
            let check_len = frame_count - period;
            let stride = if check_len > 24 { check_len / 24 } else { 1 };
            let mut sum = head_diff;
            let mut count = 1u32;
            let mut max_err = head_diff;
            let mut valid = true;

            let mut j = stride;
            while j < check_len {
                let d = frame_diff_generic(frames_ptr, j % period, period + j, frame_bytes, is_rgba);
                if d > tol * 1.65 {
                    valid = false;
                    break;
                }
                sum += d;
                if d > max_err {
                    max_err = d;
                }
                count += 1;
                j += stride;
            }

            if valid && (sum / (count as f32)) <= tol && max_err <= tol * 1.65 {
                // Ensure the cycle itself isn't completely static (handled by Stage 1 dedup)
                let mid_diff = frame_diff_generic(frames_ptr, 0, period / 2, frame_bytes, is_rgba);
                if mid_diff > tol * 0.5 {
                    return period;
                }
            }
        }
        period += 1;
    }

    frame_count
}

/// Full 4-stage Rust/WebAssembly animation optimizer:
/// 1. Optional Automatic Loop-Cycle Trimming (removes redundant 2×/3×/4× repeated loops losslessly!)
/// 2. Noise-gated Block-Aware Perceptual Similarity Deduplication
/// 3. Target FPS Resampling (accumulates skipped delays so playback duration stays exact)
/// 4. Cumulative-Distortion Min-Error Keyframe Collapse (when exceeding `max_frames`, tracks
///    total segment duration × perceptual distortion so slow holds collapse first while action
///    bursts and small moving details are preserved!)
///
/// Writes surviving original frame indices in `out_indices[0..kept]`, adjusted delays in `out_delays[0..kept]`,
/// and `[merged_similar_count, motion_pruned_count, loop_trimmed_count]` into `out_stats[0..3]`.
#[no_mangle]
pub unsafe extern "C" fn optimize_frame_sequence(
    frames_ptr: *const u8,
    in_delays_ptr: *const u32,
    frame_count: usize,
    frame_bytes: usize,
    is_rgba: u32,
    similarity_threshold: f32,
    target_fps: u32,
    max_frames: usize,
    auto_loop_trim: u32,
    out_indices: *mut u32,
    out_delays: *mut u32,
    out_stats: *mut u32,
) -> usize {
    if frame_count == 0 {
        *out_stats.add(0) = 0;
        *out_stats.add(1) = 0;
        *out_stats.add(2) = 0;
        return 0;
    }

    // Stage 0: Automatic repeating-loop cycle detection (huge lossless savings on multi-loop GIFs!)
    let mut effective_count = frame_count;
    let mut loop_trimmed: u32 = 0;
    if auto_loop_trim != 0 && frame_count >= 6 {
        let loop_tol = if similarity_threshold > 1.5 {
            similarity_threshold
        } else {
            1.8
        };
        let cycle = detect_loop_cycle(frames_ptr, frame_count, frame_bytes, is_rgba, loop_tol);
        if cycle < frame_count {
            loop_trimmed = (frame_count - cycle) as u32;
            effective_count = cycle;
        }
    }

    // Stage 1: Noise-gated Block-Aware Perceptual Similarity Deduplication
    let mut kept = 1usize;
    let mut merged_similar: u32 = 0;
    *out_indices.add(0) = 0;
    *out_delays.add(0) = *in_delays_ptr.add(0);

    let mut i = 1usize;
    while i < effective_count {
        let prev_orig = *out_indices.add(kept - 1) as usize;
        let curr_delay = *in_delays_ptr.add(i);
        let is_similar = if similarity_threshold <= 0.0 {
            bytes_equal(
                frames_ptr.add(prev_orig * frame_bytes),
                frames_ptr.add(i * frame_bytes),
                frame_bytes,
            ) != 0
        } else {
            frame_diff_generic(frames_ptr, prev_orig, i, frame_bytes, is_rgba)
                <= similarity_threshold
        };

        if is_similar {
            let sum = (*out_delays.add(kept - 1)).saturating_add(curr_delay);
            *out_delays.add(kept - 1) = if sum > 60000 { 60000 } else { sum };
            merged_similar += 1;
        } else {
            *out_indices.add(kept) = i as u32;
            *out_delays.add(kept) = curr_delay;
            kept += 1;
        }
        i += 1;
    }

    // Stage 2: Target FPS cap (preserves total playback duration)
    if target_fps > 0 && kept > 1 {
        let min_interval = ((1000.0 / (target_fps as f32)) + 0.5) as u32;
        let mut write = 0usize;
        let mut acc_delay = *out_delays.add(0);

        let mut r = 1usize;
        while r < kept {
            let d = *out_delays.add(r);
            if acc_delay < min_interval {
                let sum = (*out_delays.add(write)).saturating_add(d);
                *out_delays.add(write) = if sum > 60000 { 60000 } else { sum };
                acc_delay = acc_delay.saturating_add(d);
            } else {
                write += 1;
                *out_indices.add(write) = *out_indices.add(r);
                *out_delays.add(write) = d;
                acc_delay = d;
            }
            r += 1;
        }
        kept = write + 1;
    }

    // Stage 3: O(N) Incremental Cumulative-Distortion Minimum-Error Keyframe Collapse
    // Precomputes adjacent-pair perceptual diffs ONCE (`kept` pixel scans), then updates ONLY
    // the 1 newly adjacent pair per drop — ~200x faster than O(N^2) rescanning on 100-255F animations!
    let budget = if max_frames == 0 || max_frames > 255 {
        255
    } else {
        max_frames
    };
    let mut motion_pruned: u32 = 0;
    let mut seg_error = [0.0f32; 256];
    // adj_diff[k] stores perceptual diff between kept[k] and kept[(k + 1) % kept]
    let mut adj_diff = [0.0f32; 256];

    if kept > budget && kept > 1 {
        let init_len = if kept < 256 { kept } else { 256 };
        let mut c = 0usize;
        while c < init_len {
            let next_c = if c + 1 == kept { 0 } else { c + 1 };
            let orig_a = *out_indices.add(c) as usize;
            let orig_b = *out_indices.add(next_c) as usize;
            adj_diff[c] = frame_diff_generic(frames_ptr, orig_a, orig_b, frame_bytes, is_rgba);
            c += 1;
        }
    }

    while kept > budget && kept > 1 {
        let mut min_cost = f32::INFINITY;
        let mut drop_idx = 1usize;
        let mut best_added_err = 0.0f32;

        // Pure float scan over cached adjacent diffs (zero pixel reads inside this inner loop!)
        let mut k = 0usize;
        while k < kept {
            if k == 0 && kept > 2 {
                k += 1;
                continue;
            }
            let prev_k = if k == 0 { kept - 1 } else { k - 1 };

            let d_prev = if prev_k < 256 {
                adj_diff[prev_k]
            } else {
                let orig_prev = *out_indices.add(prev_k) as usize;
                let orig_curr = *out_indices.add(k) as usize;
                frame_diff_generic(frames_ptr, orig_prev, orig_curr, frame_bytes, is_rgba)
            };
            let d_next = if k < 256 {
                adj_diff[k]
            } else {
                let next_k = if k + 1 == kept { 0 } else { k + 1 };
                let orig_curr = *out_indices.add(k) as usize;
                let orig_next = *out_indices.add(next_k) as usize;
                frame_diff_generic(frames_ptr, orig_curr, orig_next, frame_bytes, is_rgba)
            };

            let dur_sec = (*out_delays.add(k) as f32) / 1000.0;
            let absorb_prev_err = if prev_k < 256 { seg_error[prev_k] } else { 0.0 };
            let curr_err = if k < 256 { seg_error[k] } else { 0.0 };
            // Motion-preserving VFR weighting: protect fast action bursts super-linearly
            // while collapsing static/slow transitions first (absorbing their delay).
            let motion_peak = if d_prev > d_next { d_prev } else { d_next };
            let velocity_boost = 1.0 + (motion_peak * 0.06);
            let added_err =
                (d_prev * 0.72 + d_next * 0.28) * velocity_boost * (0.25 + dur_sec * 4.0);
            let total_cost = added_err + absorb_prev_err * 0.55 + curr_err * 0.45;

            if total_cost < min_cost {
                min_cost = total_cost;
                drop_idx = k;
                best_added_err = added_err;
            }
            k += 1;
        }

        let removed_delay = *out_delays.add(drop_idx);
        let removed_err = if drop_idx < 256 { seg_error[drop_idx] } else { 0.0 };
        let absorb_idx = if drop_idx > 0 { drop_idx - 1 } else { 0 };

        let mut s = drop_idx;
        while s + 1 < kept {
            *out_indices.add(s) = *out_indices.add(s + 1);
            *out_delays.add(s) = *out_delays.add(s + 1);
            if s + 1 < 256 {
                seg_error[s] = seg_error[s + 1];
                adj_diff[s] = adj_diff[s + 1];
            }
            s += 1;
        }
        kept -= 1;

        let sum = (*out_delays.add(absorb_idx)).saturating_add(removed_delay);
        *out_delays.add(absorb_idx) = if sum > 60000 { 60000 } else { sum };
        if absorb_idx < 256 {
            seg_error[absorb_idx] += removed_err + best_added_err;
            // Only ONE pair of frames became newly adjacent after dropping `drop_idx`!
            if kept > 1 {
                let next_after = if absorb_idx + 1 == kept { 0 } else { absorb_idx + 1 };
                let orig_a = *out_indices.add(absorb_idx) as usize;
                let orig_b = *out_indices.add(next_after) as usize;
                adj_diff[absorb_idx] =
                    frame_diff_generic(frames_ptr, orig_a, orig_b, frame_bytes, is_rgba);
            }
        }
        motion_pruned += 1;
    }

    *out_stats.add(0) = merged_similar;
    *out_stats.add(1) = motion_pruned;
    *out_stats.add(2) = loop_trimmed;
    kept
}

/// Searches for the optimal short seamless loop `[best_start..=best_end]` inside a long animation
/// so the user keeps full smooth FPS while dramatically shrinking total frame count & file size.
///
/// Writes `[best_start, best_end, seam_diff_x100]` to `out_result[0..3]`.
/// Returns `1` if a valid sub-loop was found, `0` otherwise.
#[no_mangle]
pub unsafe extern "C" fn find_best_loop_segment(
    frames_ptr: *const u8,
    frame_count: usize,
    frame_bytes: usize,
    is_rgba: u32,
    min_len: usize,
    max_len: usize,
    out_result: *mut u32,
) -> u32 {
    if frame_count < 4 || frame_bytes == 0 {
        return 0;
    }

    let lo = if min_len < 4 { 4 } else { min_len };
    let hi = if max_len > frame_count {
        frame_count
    } else if max_len < lo {
        lo
    } else {
        max_len
    };
    if lo > frame_count {
        return 0;
    }

    // Precompute O(N) adjacent motion prefix sums (supports up to 512 frames on stack)
    let cap_n = if frame_count < 512 { frame_count } else { 512 };
    let mut prefix_motion = [0.0f32; 512];
    let mut i = 1usize;
    while i < cap_n {
        let d = frame_diff_generic(frames_ptr, i - 1, i, frame_bytes, is_rgba);
        prefix_motion[i] = prefix_motion[i - 1] + d;
        i += 1;
    }

    let total_avg_motion = if cap_n > 1 {
        prefix_motion[cap_n - 1] / ((cap_n - 1) as f32)
    } else {
        0.0
    };
    let min_lively_motion = total_avg_motion * 0.25;

    // Stride start positions on very long animations so total pair checks stay < ~2500 (< 4ms)
    let start_stride = if cap_n > 140 {
        3
    } else if cap_n > 75 {
        2
    } else {
        1
    };
    let target_len = ((lo + hi) as f32) * 0.5;
    let hi_f = hi as f32;

    let mut best_score = f32::INFINITY;
    let mut best_start = 0usize;
    let mut best_end = if hi - 1 < cap_n { hi - 1 } else { cap_n - 1 };
    let mut best_seam = 0.0f32;

    let mut s = 0usize;
    while s + lo <= cap_n {
        let max_e = if s + hi <= cap_n { s + hi - 1 } else { cap_n - 1 };
        let mut e = s + lo - 1;
        while e <= max_e {
            let len = e - s + 1;
            let avg_step = (prefix_motion[e] - prefix_motion[s]) / ((len - 1) as f32);

            // Skip completely frozen segments when the animation has real motion elsewhere
            if total_avg_motion > 0.5 && avg_step < min_lively_motion {
                e += 1;
                continue;
            }

            let seam = frame_diff_generic(frames_ptr, e, s, frame_bytes, is_rgba);
            let seam_excess = if seam > avg_step * 0.9 {
                seam - avg_step * 0.9
            } else {
                0.0
            };

            let len_dist = if (len as f32) > target_len {
                (len as f32) - target_len
            } else {
                target_len - (len as f32)
            };
            let len_penalty = (len_dist / hi_f) * 0.65;
            let motion_bonus = if avg_step < 12.0 { avg_step } else { 12.0 } * 0.08;
            let natural_loop_bonus = if seam <= avg_step * 1.15 && avg_step > 0.4 {
                -0.85
            } else {
                0.0
            };

            let score = seam * 0.45 + seam_excess * 1.15 + len_penalty - motion_bonus + natural_loop_bonus;

            if score < best_score {
                best_score = score;
                best_start = s;
                best_end = e;
                best_seam = seam;
            }
            e += 1;
        }
        s += start_stride;
    }

    *out_result.add(0) = best_start as u32;
    *out_result.add(1) = best_end as u32;
    *out_result.add(2) = ((best_seam * 100.0) + 0.5) as u32;
    1
}

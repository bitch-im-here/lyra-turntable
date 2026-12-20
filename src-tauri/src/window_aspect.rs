//! Proportional window resize lock on Windows (keeps all UI elements and padding
//! scaled strictly together whenever the user drags any window edge or corner).

use std::sync::atomic::{AtomicIsize, AtomicU64, Ordering};

use tauri::AppHandle;
#[cfg(windows)]
use tauri::{Manager, WindowEvent};

const TITLEBAR_LOGICAL: f64 = 44.0;
const MIN_H_LOGICAL: f64 = 460.0;
const DEFAULT_ASPECT: f64 = (1174.0 + 32.0) / 918.0;

static RATIO_X10000: AtomicU64 = AtomicU64::new((DEFAULT_ASPECT * 10_000.0) as u64);
static SCALE_X10000: AtomicU64 = AtomicU64::new(10_000);
#[cfg(windows)]
static PREV_WNDPROC: AtomicIsize = AtomicIsize::new(0);

#[tauri::command]
pub fn window_set_aspect(ratio: f64) {
    if ratio.is_finite() && (0.4..=3.0).contains(&ratio) {
        RATIO_X10000.store((ratio * 10_000.0).round() as u64, Ordering::Relaxed);
    }
}

/// Adjust a `[left, top, right, bottom]` physical-pixel window rect during `WM_SIZING`
/// so content below the titlebar stays strictly proportional (`width / (height - titlebar) == ratio`).
#[cfg(any(windows, test))]
pub(crate) fn adjust_sizing_rect(edge: u32, rc: &mut [i32; 4], ratio: f64, scale_factor: f64) {
    let sf = if scale_factor.is_finite() && scale_factor > 0.0 {
        scale_factor
    } else {
        1.0
    };
    let r = if ratio.is_finite() && ratio > 0.2 {
        ratio
    } else {
        DEFAULT_ASPECT
    };
    let titlebar = (TITLEBAR_LOGICAL * sf).round();
    let min_h = (MIN_H_LOGICAL * sf).round();
    let min_w = ((min_h - titlebar) * r).round();

    let cur_w = f64::from(rc[2] - rc[0]);
    let cur_h = f64::from(rc[3] - rc[1]);

    // Win32 WMSZ_* constants: 1=LEFT, 2=RIGHT, 3=TOP, 4=TOPLEFT, 5=TOPRIGHT,
    // 6=BOTTOM, 7=BOTTOMLEFT, 8=BOTTOMRIGHT.
    let (new_w, new_h) = match edge {
        1 | 2 => {
            let w = cur_w.max(min_w);
            let h = (w / r + titlebar).max(min_h);
            ((h - titlebar) * r, h)
        }
        3 | 6 => {
            let h = cur_h.max(min_h);
            let w = ((h - titlebar) * r).max(min_w);
            (w, h)
        }
        _ => {
            let h_avg = ((cur_h - titlebar) + (cur_w / r)) * 0.5 + titlebar;
            let h = h_avg.max(min_h);
            let w = ((h - titlebar) * r).max(min_w);
            (w, h)
        }
    };

    let w = new_w.round() as i32;
    let h = new_h.round() as i32;

    match edge {
        1 | 4 | 7 => rc[0] = rc[2] - w,
        _ => rc[2] = rc[0] + w,
    }
    match edge {
        3..=5 => rc[1] = rc[3] - h,
        _ => rc[3] = rc[1] + h,
    }
}

#[cfg(windows)]
pub fn install(app: &AppHandle) {
    use windows_sys::Win32::UI::WindowsAndMessaging::{SetWindowLongPtrW, GWLP_WNDPROC};

    let Some(win) = app.get_webview_window("main") else {
        return;
    };
    if let Ok(sf) = win.scale_factor() {
        SCALE_X10000.store((sf * 10_000.0).round() as u64, Ordering::Relaxed);
    }
    win.on_window_event(|event| {
        if let WindowEvent::ScaleFactorChanged { scale_factor, .. } = event {
            SCALE_X10000.store((*scale_factor * 10_000.0).round() as u64, Ordering::Relaxed);
        }
    });
    if let Ok(hwnd) = win.hwnd() {
        // SAFETY: subclass runs on the window's own thread; prev wndproc is invoked for unhandled msgs.
        let prev = unsafe {
            SetWindowLongPtrW(
                hwnd.0 as _,
                GWLP_WNDPROC,
                aspect_wndproc as *const () as isize,
            )
        };
        if prev != 0 {
            PREV_WNDPROC.store(prev, Ordering::SeqCst);
        }
    }
}

#[cfg(not(windows))]
pub fn install(_app: &AppHandle) {}

#[cfg(windows)]
unsafe extern "system" fn aspect_wndproc(
    hwnd: windows_sys::Win32::Foundation::HWND,
    msg: u32,
    wparam: windows_sys::Win32::Foundation::WPARAM,
    lparam: windows_sys::Win32::Foundation::LPARAM,
) -> windows_sys::Win32::Foundation::LRESULT {
    use windows_sys::Win32::Foundation::RECT;
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        CallWindowProcW, DefWindowProcW, IsZoomed, WM_DPICHANGED, WM_SIZING,
    };

    if msg == WM_DPICHANGED {
        let dpi = ((wparam >> 16) & 0xffff) as f64;
        if dpi > 0.0 {
            SCALE_X10000.store(((dpi / 96.0) * 10_000.0).round() as u64, Ordering::Relaxed);
        }
    } else if msg == WM_SIZING && unsafe { IsZoomed(hwnd) } == 0 && lparam != 0 {
        let rect = unsafe { &mut *(lparam as *mut RECT) };
        let mut arr = [rect.left, rect.top, rect.right, rect.bottom];
        let ratio = RATIO_X10000.load(Ordering::Relaxed) as f64 / 10_000.0;
        let sf = SCALE_X10000.load(Ordering::Relaxed) as f64 / 10_000.0;
        adjust_sizing_rect(wparam as u32, &mut arr, ratio, sf);
        rect.left = arr[0];
        rect.top = arr[1];
        rect.right = arr[2];
        rect.bottom = arr[3];
        return 1;
    }

    let prev = PREV_WNDPROC.load(Ordering::SeqCst);
    if prev != 0 {
        let proc_fn: unsafe extern "system" fn(
            windows_sys::Win32::Foundation::HWND,
            u32,
            windows_sys::Win32::Foundation::WPARAM,
            windows_sys::Win32::Foundation::LPARAM,
        ) -> windows_sys::Win32::Foundation::LRESULT = unsafe { std::mem::transmute(prev) };
        unsafe { CallWindowProcW(Some(proc_fn), hwnd, msg, wparam, lparam) }
    } else {
        unsafe { DefWindowProcW(hwnd, msg, wparam, lparam) }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn vertical_drag_scales_width_proportionally() {
        let mut rc = [100, 100, 700, 700]; // bottom dragged to h=600
        adjust_sizing_rect(6, &mut rc, DEFAULT_ASPECT, 1.0);
        let w = rc[2] - rc[0];
        let h = rc[3] - rc[1];
        assert_eq!(h, 600);
        let expected_w = ((600.0 - TITLEBAR_LOGICAL) * DEFAULT_ASPECT).round() as i32;
        assert!((w - expected_w).abs() <= 1);
    }

    #[test]
    fn horizontal_drag_scales_height_proportionally_and_pins_left() {
        let mut rc = [100, 50, 1000, 500]; // right dragged to w=900
        adjust_sizing_rect(2, &mut rc, DEFAULT_ASPECT, 1.0);
        assert_eq!(rc[0], 100);
        let w = rc[2] - rc[0];
        let h = rc[3] - rc[1];
        let expected_h = (f64::from(w) / DEFAULT_ASPECT + TITLEBAR_LOGICAL).round() as i32;
        assert!((h - expected_h).abs() <= 1);
    }

    #[test]
    fn top_left_corner_drag_anchors_bottom_right() {
        let mut rc = [50, 40, 1050, 840];
        adjust_sizing_rect(4, &mut rc, DEFAULT_ASPECT, 1.5);
        assert_eq!(rc[2], 1050);
        assert_eq!(rc[3], 840);
        let w = rc[2] - rc[0];
        let h = rc[3] - rc[1];
        assert!(w > 0 && h > 0);
    }

    #[test]
    fn window_set_aspect_validates_bounds_and_adjust_handles_invalid_inputs() {
        window_set_aspect(1.5);
        assert_eq!(RATIO_X10000.load(Ordering::Relaxed), 15_000);
        window_set_aspect(f64::NAN);
        window_set_aspect(0.1);
        window_set_aspect(10.0);
        assert_eq!(RATIO_X10000.load(Ordering::Relaxed), 15_000);

        let mut rc = [0, 0, 100, 100]; // tiny rect clamps to min height/width
        adjust_sizing_rect(8, &mut rc, -1.0, 0.0);
        assert!(rc[3] - rc[1] >= MIN_H_LOGICAL as i32);
        assert!(rc[2] - rc[0] > 0);

        let mut left = [100, 100, 900, 700];
        adjust_sizing_rect(1, &mut left, DEFAULT_ASPECT, 1.0);
        assert_eq!(left[2], 900);
        let mut top = [100, 100, 900, 700];
        adjust_sizing_rect(3, &mut top, DEFAULT_ASPECT, 1.0);
        assert_eq!(top[3], 700);
    }
}

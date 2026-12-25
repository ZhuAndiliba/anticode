use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use std::{
    path::{Path, PathBuf},
    sync::{
        Mutex,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
};

pub const WINDOW_STATE_FILE: &str = "window_state.json";
pub const DEFAULT_WINDOW_WIDTH: u32 = 1150;
pub const DEFAULT_WINDOW_HEIGHT: u32 = 750;
pub const MIN_WINDOW_WIDTH: u32 = 710;
pub const MIN_WINDOW_HEIGHT: u32 = 550;
const MIN_VISIBLE_OVERLAP_W: i64 = 120;
const MIN_VISIBLE_OVERLAP_H: i64 = 80;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MonitorRect {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowState {
    #[serde(default = "default_width")]
    pub width: u32,
    #[serde(default = "default_height")]
    pub height: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub x: Option<i32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub y: Option<i32>,
    #[serde(default = "default_maximized")]
    pub maximized: bool,
}

fn default_width() -> u32 {
    DEFAULT_WINDOW_WIDTH
}

fn default_height() -> u32 {
    DEFAULT_WINDOW_HEIGHT
}

fn default_maximized() -> bool {
    true
}

impl Default for WindowState {
    fn default() -> Self {
        Self {
            width: DEFAULT_WINDOW_WIDTH,
            height: DEFAULT_WINDOW_HEIGHT,
            x: None,
            y: None,
            maximized: true,
        }
    }
}

impl WindowState {
    /// Clamps dimensions to sensible minimums and validates that the saved position
    /// still intersects at least one currently connected monitor.
    pub fn sanitized(mut self, monitors: &[MonitorRect]) -> Self {
        self.width = self.width.max(MIN_WINDOW_WIDTH);
        self.height = self.height.max(MIN_WINDOW_HEIGHT);

        if monitors.is_empty() {
            return self;
        }

        if let (Some(x), Some(y)) = (self.x, self.y) {
            let matching = monitors
                .iter()
                .copied()
                .find(|m| rect_has_visible_overlap(x, y, self.width, self.height, *m));
            if let Some(m) = matching {
                self.width = self.width.min(m.width.max(MIN_WINDOW_WIDTH));
                self.height = self.height.min(m.height.max(MIN_WINDOW_HEIGHT));
            } else {
                // Saved display was unplugged or moved out of bounds; let the OS center it.
                self.x = None;
                self.y = None;
                let primary = monitors[0];
                self.width = self.width.min(primary.width.max(MIN_WINDOW_WIDTH));
                self.height = self.height.min(primary.height.max(MIN_WINDOW_HEIGHT));
            }
        } else {
            let primary = monitors[0];
            self.width = self.width.min(primary.width.max(MIN_WINDOW_WIDTH));
            self.height = self.height.min(primary.height.max(MIN_WINDOW_HEIGHT));
        }

        self
    }
}

fn rect_has_visible_overlap(x: i32, y: i32, width: u32, height: u32, monitor: MonitorRect) -> bool {
    let left = i64::from(x);
    let top = i64::from(y);
    let right = left + i64::from(width);
    let bottom = top + i64::from(height);

    let m_left = i64::from(monitor.x);
    let m_top = i64::from(monitor.y);
    let m_right = m_left + i64::from(monitor.width);
    let m_bottom = m_top + i64::from(monitor.height);

    let overlap_w = right.min(m_right) - left.max(m_left);
    let overlap_h = bottom.min(m_bottom) - top.max(m_top);
    let required_w = MIN_VISIBLE_OVERLAP_W.min(i64::from(monitor.width));
    let required_h = MIN_VISIBLE_OVERLAP_H.min(i64::from(monitor.height));
    overlap_w >= required_w && overlap_h >= required_h
}

pub fn load_window_state(config_dir: &Path) -> WindowState {
    let path = config_dir.join(WINDOW_STATE_FILE);
    let Ok(bytes) = std::fs::read(&path) else {
        return WindowState::default();
    };
    serde_json::from_slice::<WindowState>(&bytes).unwrap_or_default()
}

pub fn save_window_state(config_dir: &Path, state: &WindowState) -> Result<()> {
    std::fs::create_dir_all(config_dir)
        .with_context(|| format!("Failed to create config dir {}", config_dir.display()))?;
    let path = config_dir.join(WINDOW_STATE_FILE);
    let tmp = config_dir.join(format!("{WINDOW_STATE_FILE}.tmp"));
    let bytes = serde_json::to_vec_pretty(state)?;
    std::fs::write(&tmp, &bytes)
        .with_context(|| format!("Failed to write temporary window state {}", tmp.display()))?;
    if let Err(first_err) = std::fs::rename(&tmp, &path) {
        if path.exists() {
            let _ = std::fs::remove_file(&path);
            if std::fs::rename(&tmp, &path).is_ok() {
                return Ok(());
            }
        }
        let _ = std::fs::remove_file(&tmp);
        return Err(first_err)
            .with_context(|| format!("Failed to persist window state {}", path.display()));
    }
    Ok(())
}

/// Coordinates debounced and immediate persistence of the main desktop window geometry.
pub struct WindowStateManager {
    config_dir: PathBuf,
    current: Mutex<WindowState>,
    restoring: AtomicBool,
    generation: AtomicU64,
}

impl WindowStateManager {
    pub fn load(config_dir: PathBuf) -> Self {
        let initial = load_window_state(&config_dir);
        Self {
            config_dir,
            current: Mutex::new(initial),
            restoring: AtomicBool::new(false),
            generation: AtomicU64::new(0),
        }
    }

    pub fn snapshot(&self) -> WindowState {
        self.current.lock().unwrap().clone()
    }

    pub fn set_restoring(&self, value: bool) {
        self.restoring.store(value, Ordering::SeqCst);
    }

    pub fn is_restoring(&self) -> bool {
        self.restoring.load(Ordering::SeqCst)
    }

    /// Updates the in-memory window state from live OS geometry.
    /// Returns `Some(generation)` when state changed and should be scheduled for persistence.
    pub fn observe(
        &self,
        maximized: bool,
        minimized: bool,
        size: Option<(u32, u32)>,
        position: Option<(i32, i32)>,
    ) -> Option<u64> {
        if minimized || self.is_restoring() {
            return None;
        }
        let mut guard = self.current.lock().unwrap();
        let mut next = guard.clone();
        next.maximized = maximized;
        if !maximized {
            if let Some((w, h)) = size
                && w >= MIN_WINDOW_WIDTH
                && h >= MIN_WINDOW_HEIGHT
            {
                next.width = w;
                next.height = h;
            }
            if let Some((x, y)) = position {
                next.x = Some(x);
                next.y = Some(y);
            }
        }
        if next == *guard {
            return None;
        }
        *guard = next;
        Some(self.generation.fetch_add(1, Ordering::SeqCst) + 1)
    }

    /// Saves the current state if `generation` is still the latest observed update.
    pub fn flush_if_generation(&self, generation: u64) -> Result<()> {
        if self.generation.load(Ordering::SeqCst) != generation {
            return Ok(());
        }
        self.flush_now()
    }

    /// Persists the current in-memory window state immediately.
    pub fn flush_now(&self) -> Result<()> {
        let snapshot = self.snapshot();
        save_window_state(&self.config_dir, &snapshot)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use uuid::Uuid;

    struct TestDir(PathBuf);

    impl TestDir {
        fn new() -> Self {
            let dir = std::env::temp_dir().join(format!("anticode-winstate-{}", Uuid::new_v4()));
            std::fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }

        fn path(&self) -> &Path {
            &self.0
        }
    }

    impl Drop for TestDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn first_launch_defaults_to_maximized_and_roundtrips() {
        let dir = TestDir::new();
        let initial = load_window_state(dir.path());
        assert!(initial.maximized);
        assert_eq!(initial.width, DEFAULT_WINDOW_WIDTH);
        assert_eq!(initial.height, DEFAULT_WINDOW_HEIGHT);
        assert_eq!(initial.x, None);
        assert_eq!(initial.y, None);

        let custom = WindowState {
            width: 1440,
            height: 900,
            x: Some(120),
            y: Some(80),
            maximized: false,
        };
        save_window_state(dir.path(), &custom).unwrap();
        assert_eq!(load_window_state(dir.path()), custom);
    }

    #[test]
    fn invalid_json_falls_back_to_default_maximized() {
        let dir = TestDir::new();
        std::fs::write(dir.path().join(WINDOW_STATE_FILE), b"{not-valid-json").unwrap();
        let loaded = load_window_state(dir.path());
        assert_eq!(loaded, WindowState::default());
    }

    #[test]
    fn observe_preserves_normal_geometry_when_maximized_and_ignores_minimized() {
        let dir = TestDir::new();
        let mgr = WindowStateManager::load(dir.path().to_path_buf());

        // User restores window to normal geometry
        let gen1 = mgr
            .observe(false, false, Some((1320, 840)), Some((100, 60)))
            .expect("normal bounds should update state");
        assert_eq!(
            mgr.snapshot(),
            WindowState {
                width: 1320,
                height: 840,
                x: Some(100),
                y: Some(60),
                maximized: false,
            }
        );

        // User maximizes window: keeps previous normal bounds while marking maximized=true
        let gen2 = mgr
            .observe(true, false, Some((2560, 1440)), Some((0, 0)))
            .expect("maximize toggle should update state");
        assert!(gen2 > gen1);
        assert_eq!(
            mgr.snapshot(),
            WindowState {
                width: 1320,
                height: 840,
                x: Some(100),
                y: Some(60),
                maximized: true,
            }
        );

        // Minimized events (e.g. Windows -32000, -32000) must be ignored completely
        assert!(
            mgr.observe(false, true, Some((160, 28)), Some((-32000, -32000)))
                .is_none()
        );
        assert!(mgr.snapshot().maximized);
        assert_eq!(mgr.snapshot().x, Some(100));

        // Stale generation does not flush, latest generation persists to disk
        mgr.flush_if_generation(gen1).unwrap();
        assert!(!dir.path().join(WINDOW_STATE_FILE).exists());
        mgr.flush_if_generation(gen2).unwrap();
        assert_eq!(load_window_state(dir.path()), mgr.snapshot());
    }

    #[test]
    fn sanitized_clamps_small_sizes_and_resets_offscreen_position() {
        let monitors = [MonitorRect {
            x: 0,
            y: 0,
            width: 1920,
            height: 1080,
        }];
        let offscreen = WindowState {
            width: 400,
            height: 300,
            x: Some(3000),
            y: Some(100),
            maximized: false,
        };
        let fixed = offscreen.sanitized(&monitors);
        assert_eq!(fixed.width, MIN_WINDOW_WIDTH);
        assert_eq!(fixed.height, MIN_WINDOW_HEIGHT);
        assert_eq!(fixed.x, None);
        assert_eq!(fixed.y, None);

        let onscreen = WindowState {
            width: 1280,
            height: 820,
            x: Some(200),
            y: Some(100),
            maximized: false,
        };
        assert_eq!(onscreen.clone().sanitized(&monitors), onscreen);
    }
}

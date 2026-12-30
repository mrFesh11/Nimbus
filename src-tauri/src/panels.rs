use serde::Serialize;
use serde_json::Value;
use std::collections::{BTreeMap, HashMap};
use std::sync::Mutex;
use tauri::{AppHandle, Emitter, Manager, PhysicalPosition, PhysicalSize, WebviewUrl, WebviewWindowBuilder};

pub const MAIN: &str = "main";
pub const PREFIX: &str = "panel-";
const SHIFT: i32 = 36;
const SHIFT_STEPS: usize = 8;

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PanelInfo {
    pub label: String,
    pub kind: String,
    pub tab_id: String,
    pub server_id: String,
    #[serde(skip)]
    pub pending: bool,
}

pub enum Claim {
    Existing(String),
    Fresh(PanelInfo, usize),
}

#[derive(Default)]
pub struct Registry {
    next: u64,
    map: BTreeMap<String, PanelInfo>,
    snapshots: HashMap<String, Value>,
}

impl Registry {
    pub fn find(&self, kind: &str, tab_id: &str) -> Option<&PanelInfo> {
        self.map.values().find(|p| p.kind == kind && p.tab_id == tab_id)
    }

    pub fn add(&mut self, kind: &str, tab_id: &str, server_id: &str) -> PanelInfo {
        self.next += 1;
        let info = PanelInfo {
            label: format!("{PREFIX}{}", self.next),
            kind: kind.to_string(),
            tab_id: tab_id.to_string(),
            server_id: server_id.to_string(),
            pending: false,
        };
        self.map.insert(info.label.clone(), info.clone());
        info
    }

    pub fn claim(
        &mut self,
        kind: &str,
        tab_id: &str,
        server_id: &str,
        window_exists: impl Fn(&str) -> bool,
    ) -> Claim {
        if let Some(p) = self.find(kind, tab_id).cloned() {
            if p.pending || window_exists(&p.label) {
                return Claim::Existing(p.label);
            }
            self.remove(&p.label);
        }
        let n = self.count();
        let mut info = self.add(kind, tab_id, server_id);
        info.pending = true;
        self.map.insert(info.label.clone(), info.clone());
        Claim::Fresh(info, n)
    }

    pub fn ready(&mut self, label: &str) -> bool {
        match self.map.get_mut(label) {
            Some(p) => {
                p.pending = false;
                true
            }
            None => false,
        }
    }

    pub fn get(&self, label: &str) -> Option<&PanelInfo> {
        self.map.get(label)
    }

    pub fn count(&self) -> usize {
        self.map.len()
    }

    pub fn list(&self) -> Vec<PanelInfo> {
        self.map.values().cloned().collect()
    }

    pub fn remove(&mut self, label: &str) -> Option<PanelInfo> {
        let info = self.map.remove(label)?;
        if !self.map.values().any(|p| p.kind == "monitor" && p.server_id == info.server_id) {
            self.snapshots.remove(&info.server_id);
        }
        Some(info)
    }

    pub fn remove_server(&mut self, server_id: &str) -> Vec<PanelInfo> {
        let labels: Vec<String> = self
            .map
            .values()
            .filter(|p| p.server_id == server_id)
            .map(|p| p.label.clone())
            .collect();
        labels.iter().filter_map(|l| self.remove(l)).collect()
    }

    pub fn monitor_labels(&self, server_id: &str) -> Vec<String> {
        self.map
            .values()
            .filter(|p| p.kind == "monitor" && p.server_id == server_id)
            .map(|p| p.label.clone())
            .collect()
    }

    pub fn publish(&mut self, server_id: &str, snapshot: Value) -> Vec<String> {
        let labels = self.monitor_labels(server_id);
        if !labels.is_empty() {
            self.snapshots.insert(server_id.to_string(), snapshot);
        }
        labels
    }

    pub fn snapshot(&self, server_id: &str) -> Option<Value> {
        self.snapshots.get(server_id).cloned()
    }

    pub fn clear(&mut self) -> Vec<PanelInfo> {
        self.snapshots.clear();
        std::mem::take(&mut self.map).into_values().collect()
    }
}

pub struct Panels(pub Mutex<Registry>);

impl Panels {
    pub fn new() -> Self {
        Panels(Mutex::new(Registry::default()))
    }
}

pub fn is_panel(label: &str) -> bool {
    label.starts_with(PREFIX)
}

pub fn valid_kind(kind: &str) -> bool {
    kind == "terminal" || kind == "monitor"
}

pub fn cascade(main: (i32, i32), n: usize) -> (i32, i32) {
    let k = (n % SHIFT_STEPS + 1) as i32 * SHIFT;
    (main.0 + k, main.1 + k)
}

pub type Area = (i32, i32, u32, u32);

fn contains(area: Area, p: (i32, i32)) -> bool {
    p.0 >= area.0 && p.1 >= area.1 && p.0 < area.0 + area.2 as i32 && p.1 < area.1 + area.3 as i32
}

pub fn place(main: (i32, i32), anchor: (i32, i32), n: usize, size: (u32, u32), areas: &[Area]) -> Option<Area> {
    let area = areas
        .iter()
        .copied()
        .find(|a| contains(*a, anchor))
        .or_else(|| areas.iter().copied().find(|a| contains(*a, main)))
        .or_else(|| areas.first().copied())?;
    let w = size.0.min(area.2);
    let h = size.1.min(area.3);
    let (x, y) = cascade(main, n);
    let max_x = area.0 + area.2 as i32 - w as i32;
    let max_y = area.1 + area.3 as i32 - h as i32;
    Some((x.clamp(area.0, max_x), y.clamp(area.1, max_y), w, h))
}

fn notify_returned(app: &AppHandle, info: &PanelInfo) {
    let _ = app.emit_to(
        MAIN,
        "panel-returned",
        serde_json::json!({"tabId": info.tab_id, "kind": info.kind, "label": info.label}),
    );
}

pub const CONFIG_CHANGED: &str = "config-changed";

pub fn notify_config_changed(app: &AppHandle) {
    let labels: Vec<String> = app.state::<Panels>().0.lock().unwrap().list().into_iter().map(|p| p.label).collect();
    for l in labels {
        let _ = app.emit_to(l.as_str(), CONFIG_CHANGED, ());
    }
}

pub fn on_closed(app: &AppHandle, label: &str) {
    let removed = app.state::<Panels>().0.lock().unwrap().remove(label);
    if let Some(info) = removed {
        notify_returned(app, &info);
    }
}

pub fn close_all(app: &AppHandle) {
    let all = app.state::<Panels>().0.lock().unwrap().clear();
    for info in all {
        if let Some(w) = app.get_webview_window(&info.label) {
            let _ = w.destroy();
        }
    }
}

fn reveal(app: &AppHandle, label: &str) -> bool {
    match app.get_webview_window(label) {
        Some(w) => {
            let _ = w.show();
            let _ = w.unminimize();
            let _ = w.set_focus();
            true
        }
        None => false,
    }
}

fn spawn(app: &AppHandle, info: &PanelInfo, title: &str, n: usize) -> Result<(), String> {
    let win = WebviewWindowBuilder::new(app, &info.label, WebviewUrl::App("index.html".into()))
        .title(title)
        .inner_size(900.0, 600.0)
        .min_inner_size(420.0, 260.0)
        .visible(false)
        .build()
        .map_err(|e| format!("PANEL_SPAWN_FAILED\t{e}"))?;
    let main = app.get_webview_window(MAIN);
    let areas: Vec<Area> = main
        .as_ref()
        .and_then(|m| m.available_monitors().ok())
        .unwrap_or_default()
        .iter()
        .map(|m| {
            let w = m.work_area();
            (w.position.x, w.position.y, w.size.width, w.size.height)
        })
        .collect();
    let outer = win.outer_size().map(|s| (s.width, s.height)).unwrap_or((900, 600));
    let inner = win.inner_size().map(|s| (s.width, s.height)).unwrap_or(outer);
    let frame = (outer.0.saturating_sub(inner.0), outer.1.saturating_sub(inner.1));
    let placed = main.and_then(|m| {
        let p = m.outer_position().ok()?;
        let s = m.outer_size().map(|s| (s.width, s.height)).unwrap_or((0, 0));
        place((p.x, p.y), (p.x + s.0 as i32 / 2, p.y + s.1 as i32 / 2), n, outer, &areas)
    });
    match placed {
        Some((x, y, w, h)) => {
            if (w, h) != outer {
                let fit = PhysicalSize::new(w.saturating_sub(frame.0).max(1), h.saturating_sub(frame.1).max(1));
                let k = win.scale_factor().unwrap_or(1.0);
                let min = PhysicalSize::new(((420.0 * k) as u32).min(fit.width), ((260.0 * k) as u32).min(fit.height));
                let _ = win.set_min_size(Some(min));
                let _ = win.set_size(fit);
            }
            let _ = win.set_position(PhysicalPosition::new(x, y));
        }
        None => {
            let _ = win.center();
        }
    }
    let _ = win.show();
    let _ = win.set_focus();
    Ok(())
}

#[tauri::command]
pub async fn panel_detach(
    app: AppHandle,
    kind: String,
    tab_id: String,
    server_id: String,
    title: String,
) -> Result<String, String> {
    if !valid_kind(&kind) {
        return Err("BAD_PANEL_KIND".into());
    }
    let claim = {
        let state = app.state::<Panels>();
        let mut reg = state.0.lock().unwrap();
        reg.claim(&kind, &tab_id, &server_id, |l| app.get_webview_window(l).is_some())
    };
    let (info, n) = match claim {
        Claim::Existing(label) => {
            reveal(&app, &label);
            return Ok(label);
        }
        Claim::Fresh(info, n) => (info, n),
    };
    if let Err(e) = spawn(&app, &info, &title, n) {
        app.state::<Panels>().0.lock().unwrap().remove(&info.label);
        return Err(e);
    }
    let alive = app.state::<Panels>().0.lock().unwrap().ready(&info.label);
    if !alive {
        if let Some(w) = app.get_webview_window(&info.label) {
            let _ = w.destroy();
        }
        return Err("PANEL_CANCELLED".into());
    }
    Ok(info.label)
}

#[tauri::command]
pub fn panel_info(window: tauri::Window, state: tauri::State<'_, Panels>) -> Option<PanelInfo> {
    state.0.lock().unwrap().get(window.label()).cloned()
}

#[tauri::command]
pub fn panel_list(state: tauri::State<'_, Panels>) -> Vec<PanelInfo> {
    state.0.lock().unwrap().list()
}

#[tauri::command]
pub async fn panel_return(app: AppHandle, label: String) -> Result<(), String> {
    let removed = app.state::<Panels>().0.lock().unwrap().remove(&label);
    if let Some(info) = removed {
        notify_returned(&app, &info);
    }
    if is_panel(&label) {
        if let Some(w) = app.get_webview_window(&label) {
            let _ = w.destroy();
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn panel_close_server(app: AppHandle, server_id: String) -> Result<(), String> {
    let removed = app.state::<Panels>().0.lock().unwrap().remove_server(&server_id);
    for info in removed {
        notify_returned(&app, &info);
        if let Some(w) = app.get_webview_window(&info.label) {
            let _ = w.destroy();
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn panel_focus(app: AppHandle, label: String) -> Result<(), String> {
    if is_panel(&label) {
        reveal(&app, &label);
    }
    Ok(())
}

#[tauri::command]
pub fn metrics_publish(app: AppHandle, state: tauri::State<'_, Panels>, server_id: String, snapshot: Value) {
    let labels = state.0.lock().unwrap().publish(&server_id, snapshot.clone());
    let event = format!("metrics-{server_id}");
    for l in labels {
        let _ = app.emit_to(l.as_str(), &event, snapshot.clone());
    }
}

#[tauri::command]
pub fn metrics_snapshot(state: tauri::State<'_, Panels>, server_id: String) -> Option<Value> {
    state.0.lock().unwrap().snapshot(&server_id)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn labels_are_unique_and_prefixed() {
        let mut r = Registry::default();
        let a = r.add("terminal", "t1", "s1");
        let b = r.add("terminal", "t2", "s1");
        assert_eq!(a.label, "panel-1");
        assert_eq!(b.label, "panel-2");
        assert!(is_panel(&a.label) && !is_panel("main"));
        r.remove(&a.label);
        assert_eq!(r.add("terminal", "t3", "s1").label, "panel-3");
    }

    #[test]
    fn same_tab_is_found_not_duplicated() {
        let mut r = Registry::default();
        let a = r.add("terminal", "t1", "s1");
        assert_eq!(r.find("terminal", "t1").map(|p| p.label.clone()), Some(a.label.clone()));
        assert!(r.find("monitor", "t1").is_none());
        assert!(r.find("terminal", "t2").is_none());
        assert_eq!(r.count(), 1);
    }

    #[test]
    fn return_removes_once() {
        let mut r = Registry::default();
        let a = r.add("terminal", "t1", "s1");
        assert_eq!(r.remove(&a.label).map(|p| p.tab_id), Some("t1".to_string()));
        assert!(r.remove(&a.label).is_none());
        assert!(r.find("terminal", "t1").is_none());
        let b = r.add("terminal", "t1", "s1");
        assert_ne!(a.label, b.label);
    }

    #[test]
    fn server_removal_takes_all_its_panels() {
        let mut r = Registry::default();
        r.add("terminal", "t1", "s1");
        r.add("monitor", "o1", "s1");
        let keep = r.add("terminal", "t2", "s2");
        r.publish("s1", json!({"a": 1}));
        let gone = r.remove_server("s1");
        assert_eq!(gone.len(), 2);
        assert_eq!(r.list(), vec![keep]);
        assert!(r.snapshot("s1").is_none());
        assert!(r.remove_server("s1").is_empty());
    }

    #[test]
    fn metrics_go_only_to_monitors_of_that_server() {
        let mut r = Registry::default();
        let t = r.add("terminal", "t1", "s1");
        let m1 = r.add("monitor", "o1", "s1");
        let m2 = r.add("monitor", "o2", "s2");
        assert_eq!(r.publish("s1", json!({"cpu": 5})), vec![m1.label.clone()]);
        assert_eq!(r.snapshot("s1"), Some(json!({"cpu": 5})));
        assert_eq!(r.monitor_labels("s2"), vec![m2.label.clone()]);
        assert!(!r.monitor_labels("s1").contains(&t.label));
        assert!(r.publish("s3", json!(1)).is_empty());
        assert!(r.snapshot("s3").is_none());
    }

    #[test]
    fn snapshot_dropped_with_last_monitor() {
        let mut r = Registry::default();
        let m1 = r.add("monitor", "o1", "s1");
        let m2 = r.add("monitor", "o2", "s1");
        r.publish("s1", json!(1));
        r.remove(&m1.label);
        assert_eq!(r.snapshot("s1"), Some(json!(1)));
        r.remove(&m2.label);
        assert!(r.snapshot("s1").is_none());
    }

    #[test]
    fn clear_empties_everything() {
        let mut r = Registry::default();
        r.add("monitor", "o1", "s1");
        r.publish("s1", json!(1));
        assert_eq!(r.clear().len(), 1);
        assert_eq!(r.count(), 0);
        assert!(r.snapshot("s1").is_none());
    }

    #[test]
    fn placement_stays_inside_main_monitor() {
        assert_eq!(cascade((100, 50), 0), (136, 86));
        assert_eq!(cascade((100, 50), 8), (136, 86));
        let mons = [(0, 0, 1920, 1040), (1920, 0, 1280, 1024)];
        assert_eq!(place((100, 50), (100, 50), 0, (900, 600), &mons), Some((136, 86, 900, 600)));
        assert_eq!(place((1500, 700), (1500, 700), 3, (900, 600), &mons), Some((1020, 440, 900, 600)));
        assert_eq!(place((2000, 100), (2000, 100), 0, (900, 600), &mons), Some((2036, 136, 900, 600)));
        assert_eq!(place((3000, 900), (3000, 900), 0, (900, 600), &mons), Some((2300, 424, 900, 600)));
        assert_eq!(place((1800, 100), (2400, 500), 0, (900, 600), &mons), Some((1920, 136, 900, 600)));
    }

    #[test]
    fn placement_handles_odd_inputs() {
        let mons = [(0, 0, 800, 500)];
        assert_eq!(place((10, 10), (10, 10), 0, (900, 600), &mons), Some((0, 0, 800, 500)));
        assert_eq!(place((-3000, 100), (-3000, 100), 0, (400, 300), &mons), Some((0, 136, 400, 300)));
        assert_eq!(place((10, 10), (10, 10), 0, (900, 600), &[]), None);
        let neg = [(-1920, 0, 1920, 1080)];
        assert_eq!(place((-1800, 100), (-1800, 100), 0, (900, 600), &neg), Some((-1764, 136, 900, 600)));
        let short = [(0, 0, 1366, 540)];
        assert_eq!(place((200, 0), (600, 300), 0, (900, 600), &short), Some((236, 0, 900, 540)));
    }

    #[test]
    fn detach_claim_is_single_while_pending() {
        let mut r = Registry::default();
        let first = match r.claim("terminal", "t1", "s1", |_| false) {
            Claim::Fresh(i, n) => {
                assert_eq!(n, 0);
                assert!(i.pending);
                i
            }
            Claim::Existing(_) => panic!("fresh expected"),
        };
        match r.claim("terminal", "t1", "s1", |_| false) {
            Claim::Existing(l) => assert_eq!(l, first.label),
            Claim::Fresh(..) => panic!("duplicate window"),
        }
        assert_eq!(r.count(), 1);
        assert!(r.get(&first.label).unwrap().pending);
        r.ready(&first.label);
        assert!(!r.get(&first.label).unwrap().pending);
    }

    #[test]
    fn dead_entry_is_replaced_only_when_not_pending() {
        let mut r = Registry::default();
        let first = match r.claim("monitor", "o1", "s1", |_| false) {
            Claim::Fresh(i, _) => i,
            _ => panic!(),
        };
        r.ready(&first.label);
        match r.claim("monitor", "o1", "s1", |l| l == first.label) {
            Claim::Existing(l) => assert_eq!(l, first.label),
            _ => panic!("live window must be reused"),
        }
        match r.claim("monitor", "o1", "s1", |_| false) {
            Claim::Fresh(i, _) => assert_ne!(i.label, first.label),
            _ => panic!("dead window must be replaced"),
        }
        assert_eq!(r.count(), 1);
    }

    #[test]
    fn pending_flag_is_not_serialized() {
        let mut r = Registry::default();
        let i = match r.claim("terminal", "t1", "s1", |_| false) {
            Claim::Fresh(i, _) => i,
            _ => panic!(),
        };
        let v = serde_json::to_value(&i).unwrap();
        assert!(v.get("pending").is_none());
        assert_eq!(v["tabId"], "t1");
    }

    #[test]
    fn kinds_are_validated() {
        assert!(valid_kind("terminal") && valid_kind("monitor"));
        assert!(!valid_kind("files") && !valid_kind(""));
    }
}

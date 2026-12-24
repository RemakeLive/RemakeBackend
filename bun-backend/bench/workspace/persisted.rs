use cloud_client::{WorkspaceEdit, WorkspaceKey, WorkspaceState, WorkspaceStore};
use std::{
    io::{Read, Write},
    net::TcpListener,
    path::Path,
};
const ORIGIN: &str = "https://cloud.example";
const LIMIT: usize = 16;
fn open(dir: &Path, id: &str) -> WorkspaceStore {
    WorkspaceStore::open(dir, ORIGIN, id).unwrap()
}
fn fixture(dir: &Path) {
    let store = open(dir, "account");
    let mut state = WorkspaceState::new(ORIGIN.into(), "account".into()).unwrap();
    for i in 0..16 {
        let id = format!("test.plugin{i}");
        state.stage(WorkspaceKey::new("plugin-selections",&id).unwrap(),WorkspaceEdit::Put(serde_json::json!({"schemaVersion":1,"pluginId":id,"version":"1.0.0","enabled":true}))).unwrap();
    }
    assert_eq!(store.save(None, &state).unwrap().generation, 1);
}
fn read(dir: &Path) -> usize {
    let s = open(dir, "account").load().unwrap().unwrap();
    assert_eq!(s.generation, 1);
    s.state.pending_keys().len()
}
fn main() {
    let dir = Path::new("data");
    match std::env::args().nth(1).unwrap().as_str() {
        "seed" => fixture(dir),
        "check" => assert_eq!(read(dir), 16),
        _ => {
            let listener = TcpListener::bind("127.0.0.1:39419").unwrap();
            for mut stream in listener.incoming().flatten() {
                let mut buf = [0; 4096];
                let n = stream.read(&mut buf).unwrap();
                if !buf[..n].starts_with(b"GET / HTTP/1.1") {
                    continue;
                }
                let n = read(dir);
                let status = if n <= LIMIT {
                    "200 OK"
                } else {
                    "400 Bad Request"
                };
                let _ = write!(
                    stream,
                    "HTTP/1.1 {status}\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{n}"
                );
            }
        }
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn restart() {
        let d = tempfile::tempdir().unwrap();
        fixture(d.path());
        assert_eq!(read(d.path()), 16);
    }
    #[test]
    fn isolation() {
        let d = tempfile::tempdir().unwrap();
        fixture(d.path());
        assert!(open(d.path(), "other").load().unwrap().is_none());
    }
    #[test]
    fn stale() {
        let d = tempfile::tempdir().unwrap();
        fixture(d.path());
        let s = open(d.path(), "account");
        assert!(s.save(None, &s.load().unwrap().unwrap().state).is_err());
        assert_eq!(read(d.path()), 16);
    }
    #[test]
    fn boundary() {
        assert!(LIMIT >= 16);
        assert!(LIMIT < 20);
    }
}

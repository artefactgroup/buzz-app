use super::*;
use crate::managed_lease::VersionLease;

fn start_runtime(
    root: &Path,
    declared: &HostProcess,
    manager: buzzodz_plugins::Manager,
) -> (
    HostProcesses,
    u64,
    mpsc::UnboundedReceiver<serde_json::Value>,
) {
    let (program, lease) = VersionLease::program(root, declared, "1.0.0", manager).unwrap();
    let processes = HostProcesses::default();
    let (channel, events) = channel();
    let leases = Leases {
        _version: Some(lease),
        ..Leases::default()
    };
    let handle = processes
        .start_guarded(
            0,
            "test.plugin".into(),
            "runtime",
            command(program.to_str().unwrap(), &[]),
            None,
            channel,
            leases,
            false,
            None,
        )
        .unwrap();
    (processes, handle, events)
}

fn install_managed_runtime_fixture(
    fixture: &Path,
    root: &Path,
) -> (HostProcess, buzzodz_plugins::Manager) {
    use crate::test_executable::write_executable;

    let declared: HostProcess = serde_json::from_value(serde_json::json!({
        "id": "runtime", "program": "runtime", "managed": { "dir": "runtime" }
    }))
    .unwrap();
    for version in ["0.9.0", "1.0.0", "2.0.0", "3.0.0"] {
        let dir = root.join(version);
        std::fs::create_dir_all(&dir).unwrap();
        write_executable(
            &dir.join("runtime"),
            "#!/bin/sh\nread -r request && exec \"$0-tool\" \"$request\"\n",
        );
    }
    write_executable(
        &root.join("1.0.0/runtime-tool"),
        "#!/bin/sh\nprintf 'old:%s\\n' \"$1\"\n",
    );
    let manager =
        buzzodz_plugins::Manager::open(Some(fixture.join("data")), "test", false).unwrap();
    let plugin = fixture.join("plugin");
    std::fs::create_dir(&plugin).unwrap();
    std::fs::write(plugin.join("plugin.js"), "export function apply() {}").unwrap();
    std::fs::write(
        plugin.join("manifest.json"),
        serde_json::to_vec(&serde_json::json!({
            "id": "test.pin", "name": "Pin", "apiVersion": 1,
            "host": { "processes": [{ "id": "runtime", "program": "runtime",
                "artifact": { "path": root.join("0.9.0/runtime"), "sha256": "ab".repeat(32) }
            }] }
        }))
        .unwrap(),
    )
    .unwrap();
    buzzodz_plugins::sign_release(&plugin, &nostr::key::SecretKey::generate().to_secret_hex())
        .unwrap();
    manager.install(&plugin).unwrap();
    (declared, manager)
}

#[tokio::test]
async fn managed_processes_can_call_their_old_tool_until_the_last_exit() {
    use crate::managed::{catalog_pins, hold, read_current, switch};

    let fixture = tempfile::tempdir().unwrap();
    let root = fixture.path().join("runtime");
    let (declared, manager) = install_managed_runtime_fixture(fixture.path(), &root);
    let managed = declared.managed.as_ref().unwrap();
    let use_version = |version: &str| {
        let _held = hold(&root.join(".lock")).unwrap();
        let pins = catalog_pins(&manager, &root).unwrap();
        switch(&root, managed, "runtime", version, &pins).unwrap();
    };
    use_version("1.0.0");
    let first = start_runtime(&root, &declared, manager.clone());
    let second = start_runtime(&root, &declared, manager.clone());
    use_version("2.0.0");
    use_version("3.0.0");

    let mut replies = Vec::new();
    for ((processes, handle, mut events), input) in [(first, "one\n"), (second, "two\n")] {
        processes
            .write("test.plugin", handle, input.into(), true)
            .await
            .unwrap();
        let (reply, _, exit) = until_exit(&mut events).await;
        replies.push((reply, exit["code"].as_i64()));
    }
    assert_eq!(
        replies,
        [
            ("old:one\n".to_owned(), Some(0)),
            ("old:two\n".to_owned(), Some(0))
        ]
    );

    tokio::time::timeout(Duration::from_secs(5), async {
        while root.join("1.0.0").exists() {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("prune after the last process exits");
    let retained =
        ["0.9.0", "2.0.0", "3.0.0"].map(|version| root.join(version).join("runtime").is_file());
    assert_eq!(
        (retained, read_current(&root).as_deref()),
        ([true, true, true], Some("3.0.0"))
    );
}

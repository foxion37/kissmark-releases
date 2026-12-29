    use super::*;

    struct Fixture {
        temp: tempfile::TempDir,
        state: State,
        root: PathBuf,
        target: Target,
    }

    impl Fixture {
        fn new() -> Self {
            let temp = tempfile::tempdir().unwrap();
            let root = temp.path().join("Folder");
            let target = temp.path().join("Mirror");
            fs::create_dir(&root).unwrap();
            fs::create_dir(&target).unwrap();
            let mut state = State::default();
            state.set_root(&root).unwrap();
            let root = state.root.clone().unwrap();
            let target = Target::new(&target, Some(&root)).unwrap();
            Self { temp, state, root, target }
        }

        fn send(&mut self, name: &str, previous: Option<&str>) -> Result<(), MirrorError> {
            let relative = Path::new(name);
            let bytes = read_source(&self.state, &self.root.join(relative))?.unwrap().1;
            let dir = LockedDir::target(&self.target.path, Some(&self.root))?;
            if let Some(previous) = previous { self.target.queue_rename(&self.root, relative, Path::new(previous)); }
            let mut result = Report::new();
            self.target.send(&dir, &self.root, relative, &bytes, digest_bytes(&bytes)?, &mut result);
            result.failures.first().map_or(Ok(()), |failure| Err(failure.reason))
        }
    }

    #[test]
    fn rejects_overlap_both_ways_and_non_local_paths() {
        let f = Fixture::new();
        let child = f.root.join("child");
        fs::create_dir(&child).unwrap();
        for folder in [&f.root, &child, &f.root.parent().unwrap().to_path_buf()] {
            assert_eq!(Target::new(folder, Some(&f.root)).unwrap_err(), MirrorError::Overlap);
        }
        for path in [r"\\server\share\folder", r"\\?\C:\folder", r"\\.\C:\folder", r"C:\NUL"] {
            assert_eq!(local_path(Path::new(path)), Err(MirrorError::UnsafePath));
        }
    }

    fn junction(path: &Path, target: &Path) {
        use std::os::windows::process::CommandExt;
        let command = format!(r#"mklink /J "{}" "{}""#, path.display(), target.display());
        assert!(std::process::Command::new("cmd.exe").args(["/d", "/c"]).raw_arg(command).output().unwrap().status.success());
    }

    #[test]
    fn refuses_junction_as_target_or_destination_parent() {
        let mut f = Fixture::new();
        let outside = f.temp.path().join("outside");
        fs::create_dir(&outside).unwrap();
        let alias = f.target.path.join("linked");
        junction(&alias, &outside);
        assert_eq!(Target::new(&alias, Some(&f.root)).unwrap_err(), MirrorError::UnsafePath);
        fs::create_dir(f.root.join("linked")).unwrap();
        fs::write(f.root.join("linked/note.md"), b"saved").unwrap();
        assert_eq!(f.send("linked/note.md", None), Err(MirrorError::UnsafePath));
        assert!(!outside.join("note.md").exists());
        fs::remove_dir(alias).unwrap();
    }

    #[test]
    fn replaces_only_its_last_bytes_and_keeps_bom_and_crlf() {
        let mut f = Fixture::new();
        let src = f.root.join("note.md");
        let dst = f.target.path.join("note.md");
        fs::write(&src, b"\xEF\xBB\xBFsaved\r\n").unwrap();
        fs::write(&dst, b"mine").unwrap();
        assert_eq!(f.send("note.md", None), Err(MirrorError::ExistingFile));
        assert_eq!(fs::read(&dst).unwrap(), b"mine");
        fs::remove_file(&dst).unwrap();
        f.send("note.md", None).unwrap();
        assert_eq!(fs::read(&dst).unwrap(), b"\xEF\xBB\xBFsaved\r\n");
        // Replacement must publish a new file, leaving a reader of the old one intact.
        let mut reader = fs::File::open(&dst).unwrap();
        fs::write(&src, b"new\r\n").unwrap();
        f.send("note.md", None).unwrap();
        let mut before = Vec::new();
        reader.read_to_end(&mut before).unwrap();
        assert_eq!(before, b"\xEF\xBB\xBFsaved\r\n");
        assert_eq!(fs::read(&dst).unwrap(), b"new\r\n");
        drop(reader);
        fs::write(&dst, b"external").unwrap();
        assert_eq!(f.send("note.md", None), Err(MirrorError::ChangedExternally));
        assert_eq!(fs::read(&dst).unwrap(), b"external");
    }

    #[test]
    fn rename_cleans_owned_copy_and_reports_external_copy() {
        let mut f = Fixture::new();
        for (old, new, edit) in [("a.md", "b.md", false), ("c.md", "d.md", true)] {
            let old_source = f.root.join(old);
            fs::write(&old_source, b"saved").unwrap();
            f.send(old, None).unwrap();
            let old_copy = f.target.path.join(old);
            if edit { fs::write(&old_copy, b"external").unwrap(); }
            fs::rename(&old_source, f.root.join(new)).unwrap();
            assert_eq!(f.send(new, Some(old)), if edit { Err(MirrorError::ChangedExternally) } else { Ok(()) });
            assert_eq!(fs::read(f.target.path.join(new)).unwrap(), b"saved");
            if edit { assert_eq!(fs::read(&old_copy).unwrap(), b"external"); }
            else { assert!(!old_copy.exists()); }
            if edit {
                assert!(f.target.pending.is_empty());
                f.send(new, None).unwrap();
                assert_eq!(fs::read(old_copy).unwrap(), b"external");
            }
        }
    }

    #[test]
    fn differently_cased_destination_parent_keeps_the_same_record() {
        let mut f = Fixture::new();
        fs::create_dir(f.root.join("NOTES")).unwrap();
        fs::create_dir(f.target.path.join("notes")).unwrap();
        let source = f.root.join("NOTES/One.md");
        let previous = f.target.path.join("notes/One.md");
        fs::write(&source, b"first").unwrap();
        f.send("NOTES/One.md", None).unwrap();
        fs::write(&source, b"second").unwrap();
        f.send("NOTES/One.md", None).unwrap();
        assert_eq!(fs::read(&previous).unwrap(), b"second");
        fs::rename(&source, f.root.join("NOTES/Two.md")).unwrap();
        f.send("NOTES/Two.md", Some("NOTES/One.md")).unwrap();
        assert!(!previous.exists());
        assert_eq!(fs::read(f.target.path.join("notes/Two.md")).unwrap(), b"second");
    }

    #[test]
    fn adopts_an_identical_copy_without_replacing_its_file() {
        let mut f = Fixture::new();
        let src = f.root.join("same.md");
        let copy = f.target.path.join("same.md");
        fs::write(&src, b"same\r\n").unwrap();
        fs::write(&copy, b"same\r\n").unwrap();
        let old_file = File::open(&copy).unwrap();
        f.send("same.md", None).unwrap();
        assert_eq!(file_key(&File::open(&copy).unwrap()).unwrap(), file_key(&old_file).unwrap());
        fs::write(&src, b"next\r\n").unwrap();
        f.send("same.md", None).unwrap();
        assert_eq!(fs::read(&copy).unwrap(), b"next\r\n");
    }

    #[test]
    fn new_failures_are_reported_once_and_a_success_only_clears_its_own_path() {
        let mut f = Fixture::new();
        let send = |f: &mut Fixture, name: &str| {
            let mut store = Store { targets: vec![Target::new(&f.target.path, Some(&f.root)).unwrap()], ..Store::default() };
            std::mem::swap(&mut store.targets[0], &mut f.target);
            let path = f.root.join(name);
            let newly_failed = send_one(&f.state, &mut store, &path, None);
            std::mem::swap(&mut store.targets[0], &mut f.target);
            newly_failed
        };
        for name in ["a.md", "b.md"] {
            fs::write(f.root.join(name), b"source").unwrap();
            fs::write(f.target.path.join(name), b"external").unwrap();
            assert_eq!(send(&mut f, name).len(), 1);
        }
        assert!(send(&mut f, "A.md").is_empty());
        fs::remove_file(f.target.path.join("a.md")).unwrap();
        assert!(send(&mut f, "a.md").is_empty());
        fs::remove_file(f.root.join("b.md")).unwrap();
        assert!(send(&mut f, "b.md").is_empty());
        let failures = &f.target.result.as_ref().unwrap().failures;
        assert_eq!(failures.len(), 1);
        assert_eq!(failures[0].path, Path::new("b.md"));
    }

    #[test]
    fn corrupt_or_future_settings_are_backed_up_and_start_empty() {
        for bytes in [b"broken".as_slice(), br#"{"version":99,"targets":[]}"#] {
            let temp = tempfile::tempdir().unwrap();
            let file = temp.path().join("mirror.json");
            fs::write(&file, bytes).unwrap();
            assert!(Store::read(temp.path()).unwrap().targets.is_empty());
            let entries: Vec<_> = fs::read_dir(temp.path()).unwrap().map(Result::unwrap).collect();
            let backup = entries.iter().find(|e| e.file_name().to_string_lossy().starts_with("mirror.json.bak-")).unwrap();
            assert_eq!(fs::read(backup.path()).unwrap(), bytes);
            assert_eq!(serde_json::from_slice::<serde_json::Value>(&fs::read(file).unwrap()).unwrap()["version"], 1);
        }
    }

    #[test]
    fn legacy_hash_array_migrates_to_hex_under_a_folded_key() {
        let f = Fixture::new();
        let legacy = [0_u8; 32];
        let bytes = serde_json::json!({"targets":[{
            "path":f.target.path, "result":null, "pending":{},
            "written":{"NOTES\\One.md": legacy}
        }]});
        fs::write(f.temp.path().join("mirror.json"), serde_json::to_vec(&bytes).unwrap()).unwrap();
        let store = Store::read(f.temp.path()).unwrap();
        store.save(f.temp.path()).unwrap();
        let saved: serde_json::Value = serde_json::from_slice(&fs::read(f.temp.path().join("mirror.json")).unwrap()).unwrap();
        assert_eq!(saved["targets"][0]["written"]["notes\\one.md"], "0".repeat(64));
    }

    #[test]
    fn unsupported_posix_rename_uses_native_replace_if_exists() {
        let f = Fixture::new();
        let dst = f.target.path.join("old.md");
        let src = f.target.path.join("new.md");
        fs::write(&dst, b"old").unwrap();
        fs::write(&src, b"new").unwrap();
        let staged = OpenOptions::new().access_mode(GENERIC_WRITE | DELETE).open(&src).unwrap();
        let checked = open_copy(&dst, false).unwrap().unwrap();
        replace_staged(&staged, &dst, checked, |_, _, _| Err(io::Error::from_raw_os_error(ERROR_NOT_SUPPORTED as i32))).unwrap();
        assert_eq!(fs::read(dst).unwrap(), b"new");
        assert!(!src.exists());
    }

    #[test]
    fn bulk_ignores_hidden_entries_and_checkpoints_a_partial_batch() {
        let f = Fixture::new();
        fs::create_dir(f.root.join(".private")).unwrap();
        fs::write(f.root.join(".private/note.md"), b"private").unwrap();
        fs::write(f.root.join(".secret.md"), b"secret").unwrap();
        fs::write(f.root.join("public.md"), b"public").unwrap();
        let config = f.temp.path().join("config");
        Store { targets: vec![f.target], ..Store::default() }.save(&config).unwrap();
        let mirrors = Mirrors::default();
        send_all(&f.state, &mirrors, &config).unwrap();
        let stored = Store::read(&config).unwrap();
        let target = &stored.targets[0];
        assert_eq!(target.result.as_ref().unwrap().sent, 1);
        assert_eq!(target.written.len(), 1);
        assert!(!target.path.join(".private").exists());
        assert!(!target.path.join(".secret.md").exists());
        assert_eq!(fs::read(target.path.join("public.md")).unwrap(), b"public");
    }

    #[test]
    fn cloud_attribute_skip_never_opens_content() {
        assert!(online_only(0x0040_0000 | 0x20));
        assert!(online_only(0x0004_0000));
        assert!(online_only(0x1000));
        assert!(!online_only(0x400 | 0x20));
        assert!(matches!(bulk_entry(Path::new("cloud"), true, false, false, 0x0040_0000), Some(BulkEntry::Skip)));
        assert!(matches!(bulk_entry(Path::new("note.md"), false, true, false, 0x0004_0000), Some(BulkEntry::Skip)));
        assert!(bulk_entry(Path::new("hidden.md"), false, true, false, FILE_ATTRIBUTE_HIDDEN).is_none());
    }

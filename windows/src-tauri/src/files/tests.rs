    use super::*;
    use FileError::*;

    // A non-ASCII profile path breaks some tools, so on Windows temp dirs live under the ASCII path below.
    fn tmp() -> tempfile::TempDir {
        let base = if cfg!(windows) { PathBuf::from(r"C:\km\tmp") } else { std::env::temp_dir() };
        fs::create_dir_all(&base).unwrap();
        tempfile::Builder::new().prefix("t3-").tempdir_in(base).unwrap()
    }

    fn state(root: &Path) -> State {
        let mut s = State::default();
        s.set_root(root).unwrap();
        s
    }

    fn put(dir: &Path, rel: &str, bytes: &[u8]) -> String {
        let p = dir.join(rel);
        fs::create_dir_all(p.parent().unwrap()).unwrap();
        fs::write(&p, bytes).unwrap();
        p.to_string_lossy().into_owned()
    }

    fn names(v: &[DirEntry]) -> Vec<&str> {
        v.iter().map(|e| e.name.as_str()).collect()
    }

    #[test]
    fn list_dir_orders_filters_and_skips_hidden() {
        let t = tmp();
        let s = state(t.path());
        for d in ["b folder", "A folder", ".dotdir"] {
            fs::create_dir(t.path().join(d)).unwrap();
        }
        for f in ["10.md", "2.md", "a.MD", "x.markdown", "n.txt", ".dot.md", "hid.md"] {
            put(t.path(), f, b"x");
        }
        #[cfg(windows)]
        {
            let h = t.path().join("hid.md");
            assert!(std::process::Command::new("attrib").arg("+h").arg(&h).status().unwrap().success());
            // A junction (and a file symlink when the account may create one) is skipped, not followed.
            let link = t.path().join("junction");
            let out = std::process::Command::new("cmd").args(["/C", "mklink", "/J"]).arg(&link).arg(t.path().join("A folder")).output().unwrap();
            assert!(out.status.success(), "mklink /J failed");
            let _ = std::os::windows::fs::symlink_file(t.path().join("2.md"), t.path().join("sym.md"));
        }
        let got = s.list_dir(t.path().to_str().unwrap()).unwrap();
        assert_eq!(names(&got), ["A folder", "b folder", "2.md", "10.md", "a.MD", "x.markdown"]);
        assert_eq!(got[0].kind, Kind::Folder);
        assert_eq!(got[2].kind, Kind::Document);
        assert_eq!(got[2].path, dunce::canonicalize(t.path()).unwrap().join("2.md").to_string_lossy());
    }

    #[cfg(windows)]
    #[test]
    fn case_sensitive_siblings_have_distinct_folder_and_pin_grants() {
        let t = tmp();
        let out = std::process::Command::new("fsutil.exe")
            .args(["file", "setCaseSensitiveInfo"]).arg(t.path()).arg("enable").output();
        // fsutil can exit 0 without changing anything, so check the folder itself: a file that is also found
        // under its uppercase name means the folder still ignores case.
        let probe = t.path().join("case-probe");
        fs::write(&probe, b"").unwrap();
        let ignores_case = t.path().join("CASE-PROBE").exists();
        fs::remove_file(&probe).unwrap();
        match out {
            Ok(out) if out.status.success() && !ignores_case => println!("fsutil case sensitivity enabled"),
            out => {
                if ignores_case {
                    println!("the folder still ignores case after fsutil");
                }
                match out {
                    Ok(out) => println!("fsutil failed ({}): {} {}", out.status,
                        String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr)),
                    Err(e) => println!("fsutil could not start: {e}"),
                }
                let root = t.path().join("Notes");
                let sibling = t.path().join("notes");
                let approved = FileId { volume: 1, index: 2 };
                let other = FileId { volume: 1, index: 3 };
                let state = State { root: Some(root.clone()), root_id: Some(approved), ..State::default() };
                let id = |p: &Path| Some(if p == root { approved } else { other });
                assert!(state.in_root_with(&root.join("a.md"), id));
                assert!(!state.in_root_with(&sibling.join("a.md"), id));
                let pin = Grant { path: t.path().join("Pinned.md"), saved_alias: None, binding: GrantBinding::Parent(approved) };
                assert!(pin.matches(&pin.path, || Some(approved)));
                assert!(!pin.matches(&t.path().join("pinned.md"), || Some(approved)));
                assert!(!pin.matches(&sibling.join("Pinned.md"), || Some(other)));
                return;
            }
        }
        let inside = put(t.path(), r"Notes\a.md", b"allowed");
        let sibling = put(t.path(), r"notes\a.md", b"other folder");
        let pinned = put(t.path(), "Pinned.md", b"allowed pin");
        let other = put(t.path(), "pinned.md", b"other file");
        let mut s = state(&t.path().join("Notes"));
        s.pins.push(Grant::from_saved(Path::new(&pinned)).unwrap().bind().unwrap());
        let mut without_ids = s.clone();
        without_ids.set_root_with(&t.path().join("Notes"), |_| None).unwrap();
        without_ids.pins[0].binding = GrantBinding::CanonicalPath;
        assert_eq!(without_ids.read_document(&inside).unwrap().text, "allowed");
        assert_eq!(without_ids.read_document(&pinned).unwrap().text, "allowed pin");
        assert_eq!(without_ids.read_document(&sibling), Err(OutsideFolder));
        assert_eq!(without_ids.read_document(&other), Err(OutsideFolder));

        assert_eq!(s.read_document(&inside).unwrap().text, "allowed");
        assert_eq!(s.read_document(&pinned).unwrap().text, "allowed pin");
        for refused in [&sibling, &other] {
            assert_eq!(s.reveal_target(refused), Err(OutsideFolder));
            assert_eq!(s.read_document(refused), Err(OutsideFolder));
        }
        assert_eq!(s.rename_document(&pinned, "pinned"), Err(DestinationExists));
        s.open_document(&pinned).unwrap();
        s.pins.clear();
        replace_externally(&pinned, b"replacement");
        let reloaded = s.read_document(&pinned).unwrap();
        assert_eq!(reloaded.text, "replacement");
        s.write_document(&pinned, "saved", false, Some(reloaded.version)).unwrap();
        assert_eq!(s.read_document(&pinned).unwrap().text, "saved");
        assert_eq!(s.read_document(&other), Err(OutsideFolder));
        assert_eq!(s.write_document(&other, "denied", false, None), Err(OutsideFolder));
        assert_eq!(fs::read(&other).unwrap(), b"other file");
    }

    #[test]
    fn outside_or_non_markdown_is_outside_folder() {
        let t = tmp();
        let root = t.path().join("root");
        fs::create_dir(&root).unwrap();
        let outside = put(t.path(), "other.md", b"x");
        let txt = put(&root, "n.txt", b"x");
        let escape = format!("{}\\..\\other.md", root.display());
        let mut s = state(&root);
        for p in [&outside, &txt, &escape] {
            assert_eq!(s.read_document(p).unwrap_err(), OutsideFolder, "{p}");
            assert_eq!(s.write_document(p, "y", false, None).unwrap_err(), OutsideFolder, "{p}");
            assert_eq!(s.rename_document(p, "z").unwrap_err(), OutsideFolder, "{p}");
        }
        assert_eq!(fs::read(&outside).unwrap(), b"x");
        assert_eq!(s.list_dir(t.path().to_str().unwrap()).unwrap_err(), OutsideFolder);
        assert_eq!(s.create_document(t.path().to_str().unwrap(), "t", "").unwrap_err(), OutsideFolder);
        // no Folder open at all
        assert_eq!(State::default().read_document(&outside).unwrap_err(), OutsideFolder);
        // missing inside the Folder is notFound, missing outside does not say so
        assert_eq!(s.read_document(&format!("{}\\gone.md", root.display())).unwrap_err(), NotFound);
        assert_eq!(s.read_document(&format!("{}\\gone.md", t.path().display())).unwrap_err(), OutsideFolder);
    }

    #[cfg(windows)]
    #[test]
    fn junction_out_of_the_folder_is_outside_folder() {
        let t = tmp();
        let root = t.path().join("root");
        fs::create_dir(&root).unwrap();
        let secret = put(t.path(), "elsewhere\\s.md", b"secret");
        let link = root.join("link");
        let out = std::process::Command::new("cmd").args(["/C", "mklink", "/J"]).arg(&link).arg(t.path().join("elsewhere")).output().unwrap();
        assert!(out.status.success());
        let s = state(&root);
        let via = link.join("s.md").to_string_lossy().into_owned();
        assert_eq!(s.read_document(&via).unwrap_err(), OutsideFolder);
        assert_eq!(s.write_document(&via, "x", false, None).unwrap_err(), OutsideFolder);
        assert_eq!(s.list_dir(link.to_str().unwrap()).unwrap_err(), OutsideFolder);
        assert_eq!(fs::read(&secret).unwrap(), b"secret");
        fs::remove_dir(&link).unwrap(); // removes the junction only
    }

    #[test]
    fn a_verbatim_spelling_with_dots_is_refused_rather_than_collapsed() {
        for p in [r"\\?\C:\a\link\..\b.md", r"\\?\C:\a\.\b.md", r"\\?\UNC\srv\share\..\b.md", r"\\?\C:\a\.."] {
            assert!(links_elsewhere(Path::new(p), |_| true), "{p}");
        }
        for p in [r"C:\a\..\b.md", r"\\?\C:\a\b..md", r"\\?\C:\a\...\b.md", r"\\?\C:\a\.b\c.md"] {
            assert!(!verbatim_with_dots(Path::new(p)), "{p}");
        }
    }

    #[cfg(windows)]
    #[test]
    fn only_drive_and_volume_link_targets_are_local() {
        for p in [r"C:\a", r"\\?\C:\a", r"\\?\Volume{0b1c2d3e}\a"] {
            assert!(on_a_drive(Path::new(p)), "{p}");
        }
        for p in [r"\\srv\share\a", r"\\?\UNC\srv\share\a", r"\\.\pipe\a", r"\\?\GLOBALROOT\Device\Mup\srv\share", r"\a", "a"] {
            assert!(!on_a_drive(Path::new(p)), "{p}");
        }
    }

    #[cfg(windows)]
    #[test]
    fn a_link_to_a_share_is_refused_without_looking_the_share_up() {
        use std::os::windows::fs::{symlink_dir, symlink_file};
        let t = tmp();
        let root = t.path().join("root");
        put(&root, r"notes\a.md", b"x");
        let remote = r"\\km-no-such-host.invalid\share";
        // Making a symlink needs developer mode or elevation.
        if symlink_file(format!(r"{remote}\a.md"), root.join("remote.md")).is_err() {
            return;
        }
        symlink_dir(remote, root.join("share")).unwrap();
        // A local link that leads to one, and local links that stay on the drive.
        symlink_file(r"..\remote.md", root.join(r"notes\chain.md")).unwrap();
        symlink_file(r"notes\a.md", root.join("near.md")).unwrap();
        symlink_dir(root.join("notes"), root.join("alias")).unwrap();
        let s = state(&root);
        let at = |rel: &str| root.join(rel).to_string_lossy().into_owned();
        // A lookup of this host would answer NotFound.
        for p in ["remote.md", r"share\a.md", r"share\gone.md", r"notes\chain.md"] {
            assert_eq!(s.read_document(&at(p)).unwrap_err(), OutsideFolder, "{p}");
        }
        // Collapsing this spelling would drop the link before it was ever read.
        let dotted = format!(r"\\?\{}\share\..\notes\a.md", root.display());
        assert_eq!(s.read_document(&dotted).unwrap_err(), OutsideFolder);
        assert_eq!(s.list_dir(&at("share")).unwrap_err(), OutsideFolder);
        assert!(Grant::from_saved(Path::new(&at("remote.md"))).unwrap().bind().is_none());
        for p in ["near.md", r"alias\a.md"] {
            assert_eq!(s.read_document(&at(p)).unwrap().text, "x", "{p}");
        }
    }

    #[test]
    fn valid_name_rules() {
        for bad in ["", "CON", "con.md", "Nul", "aux.tar.gz", "COM1", "lpt9.md", "COM¹", "con .md", "a:b", "x.", "x ", "a/b", "a\\b", "a|b", "a?b", "a*b", "a<b", "a\"b", "tab\there"] {
            assert!(!valid_name(bad), "{bad:?} should be rejected");
        }
        for good in ["제목 없음", "T", "COM", "COM0", "COM10", "console", "a.b", "회의록 2026.12", "con-x"] {
            assert!(valid_name(good), "{good:?} should be accepted");
        }
        assert!(!valid_name(&"가".repeat(241)));
    }

    #[test]
    fn create_document_numbers_taken_names() {
        let t = tmp();
        let mut s = state(t.path());
        let d = t.path().to_str().unwrap();
        let a = s.create_document(d, "T", "one").unwrap();
        let b = s.create_document(d, "T", "two").unwrap();
        assert!(a.path.ends_with("T.md") && b.path.ends_with("T 2.md"), "{} {}", a.path, b.path);
        assert_eq!((a.text.as_str(), b.text.as_str()), ("one", "two"));
        assert_eq!(b.relative.as_deref(), Some("T 2.md"));
        // T.MD counts as taken (NTFS is case-insensitive); a typed `.md` suffix is not doubled
        put(t.path(), "U.MD", b"x");
        assert!(s.create_document(d, "U.md", "").unwrap().path.ends_with("U 2.md"));
        assert_eq!(s.create_document(d, "CON", "").unwrap_err(), InvalidName);
        assert_eq!(s.create_document(d, "a:b", "").unwrap_err(), InvalidName);
        assert_eq!(s.create_document(d, "  ", "").unwrap_err(), InvalidName);
        assert_eq!(s.create_document(&format!("{d}\\nope"), "T", "").unwrap_err(), NotFound);
    }

    #[test]
    fn document_version_follows_outside_writes_inside_the_folder_only() {
        let t = tmp();
        let root = t.path().join("root");
        fs::create_dir(&root).unwrap();
        let s = state(&root);
        let p = put(&root, "a.md", b"first");
        let read = s.read_document(&p).unwrap().version;
        assert_eq!(s.document_version(&p).unwrap(), read);
        fs::write(&p, b"first, then the agent").unwrap();
        let changed = s.document_version(&p).unwrap();
        assert_ne!(changed, read);
        assert_eq!(changed, s.read_document(&p).unwrap().version);
        let outside = put(t.path(), "outside.md", b"x");
        assert_eq!(s.document_version(&outside).unwrap_err(), OutsideFolder);
        assert_eq!(s.document_version(&format!("{}\\gone.md", root.display())).unwrap_err(), NotFound);
    }

    #[test]
    fn stale_expected_never_writes() {
        let t = tmp();
        let s = state(t.path());
        let p = put(t.path(), "a.md", b"first");
        let v = s.read_document(&p).unwrap().version;
        std::thread::sleep(Duration::from_millis(30));
        fs::write(&p, b"other").unwrap(); // same size, newer mtime
        assert_eq!(s.write_document(&p, "mine!", false, Some(v)).unwrap_err(), ChangedExternally);
        assert_eq!(fs::read(&p).unwrap(), b"other");
        fs::write(&p, b"longer text").unwrap(); // different size
        assert_eq!(s.write_document(&p, "mine", false, Some(v)).unwrap_err(), ChangedExternally);
        assert_eq!(fs::read(&p).unwrap(), b"longer text");
        // the fresh version writes, and the returned version is what a read sees next
        let fresh = s.read_document(&p).unwrap().version;
        let after = s.write_document(&p, "mine", false, Some(fresh)).unwrap();
        assert_eq!(after, s.read_document(&p).unwrap().version);
        assert_eq!(fs::read(&p).unwrap(), b"mine");
    }

    #[test]
    fn bom_and_crlf_round_trip_byte_exact() {
        let t = tmp();
        let s = state(t.path());
        let bom_bytes = [&[0xEF, 0xBB, 0xBF][..], "# 제목\r\n\r\n본문\r\n".as_bytes()].concat();
        let p = put(t.path(), "bom.md", &bom_bytes);
        let f = s.read_document(&p).unwrap();
        assert!(f.bom && !f.text.contains('\u{FEFF}') && f.text == "# 제목\r\n\r\n본문\r\n");
        s.write_document(&p, &f.text, f.bom, Some(f.version)).unwrap();
        assert_eq!(fs::read(&p).unwrap(), bom_bytes);
        // dropping the flag drops the BOM, nothing else
        let f = s.read_document(&p).unwrap();
        s.write_document(&p, &f.text, false, Some(f.version)).unwrap();
        assert_eq!(fs::read(&p).unwrap(), &bom_bytes[3..]);
        let plain = put(t.path(), "plain.md", b"a\r\nb\r\n\r\nc");
        let f = s.read_document(&plain).unwrap();
        assert!(!f.bom);
        s.write_document(&plain, &f.text, f.bom, Some(f.version)).unwrap();
        assert_eq!(fs::read(&plain).unwrap(), b"a\r\nb\r\n\r\nc");
    }

    #[test]
    fn an_oversized_document_is_refused_not_read() {
        let t = tmp();
        let s = state(t.path());
        let p = put(t.path(), "huge.md", b"");
        fs::OpenOptions::new().write(true).open(&p).unwrap().set_len(MAX_DOCUMENT_BYTES + 1).unwrap();
        assert_eq!(s.read_document(&p).unwrap_err(), TooLarge);
        let edge = put(t.path(), "edge.md", b"");
        fs::OpenOptions::new().write(true).open(&edge).unwrap().set_len(MAX_DOCUMENT_BYTES).unwrap();
        // Exactly at the limit is read (zeros are valid UTF-8).
        assert_eq!(s.read_document(&edge).unwrap().text.len() as u64, MAX_DOCUMENT_BYTES);
    }

    #[test]
    fn invalid_utf8_is_not_utf8_and_untouched() {
        let t = tmp();
        let s = state(t.path());
        let cp949 = [0xB0, 0xA1, 0xB3, 0xAA, 0xB4, 0xD9, 0x0D, 0x0A]; // 가나다
        let p = put(t.path(), "legacy.md", &cp949);
        assert_eq!(s.read_document(&p).unwrap_err(), NotUtf8);
        assert_eq!(fs::read(&p).unwrap(), cp949);
        // a lone BOM is valid and empty
        let e = put(t.path(), "empty.md", &[0xEF, 0xBB, 0xBF]);
        let f = s.read_document(&e).unwrap();
        assert!(f.bom && f.text.is_empty());
    }

    #[test]
    fn write_keeps_created_time_and_leaves_no_temp_file() {
        let t = tmp();
        let s = state(t.path());
        let p = put(t.path(), "a.md", b"one");
        let before = s.read_document(&p).unwrap().version;
        std::thread::sleep(Duration::from_millis(30));
        let after = s.write_document(&p, "two", false, Some(before)).unwrap();
        assert_eq!(after.created_ms, before.created_ms, "created time must survive a write");
        assert_ne!(after.size, 0);
        let left: Vec<_> = fs::read_dir(t.path()).unwrap().map(|e| e.unwrap().file_name()).collect();
        assert_eq!(left, ["a.md"]);
    }

    #[cfg(windows)]
    #[test]
    fn locked_target_retries_then_write_failed() {
        use std::os::windows::fs::OpenOptionsExt;
        let t = tmp();
        let s = state(t.path());
        let p = put(t.path(), "locked.md", b"keep");
        let v = s.read_document(&p).unwrap().version;
        let hold = fs::OpenOptions::new().read(true).share_mode(0).open(&p).unwrap();
        let t0 = std::time::Instant::now();
        let r = s.write_document(&p, "new", false, Some(v));
        let took = t0.elapsed();
        assert_eq!(r.unwrap_err(), WriteFailed);
        assert!(took >= Duration::from_millis(300), "1 try and 3 retries, 100 ms apart: took {took:?}");
        drop(hold);
        assert_eq!(fs::read(&p).unwrap(), b"keep");
        let left: Vec<_> = fs::read_dir(t.path()).unwrap().map(|e| e.unwrap().file_name()).collect();
        assert_eq!(left, ["locked.md"], "temp file removed");
        s.write_document(&p, "new", false, Some(v)).unwrap(); // lock gone: the write goes through
        assert_eq!(fs::read(&p).unwrap(), b"new");
    }

    // A target open with delete sharing (Defender, the indexer, OneDrive) is still replaced, and the saved
    // file does not carry FILE_ATTRIBUTE_TEMPORARY (0x100), which OneDrive does not sync.
    #[cfg(windows)]
    #[test]
    fn write_over_a_shared_open_target_is_not_temporary() {
        use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
        let t = tmp();
        let s = state(t.path());
        let p = put(t.path(), "shared.md", b"keep");
        let v = s.read_document(&p).unwrap().version;
        let hold = fs::OpenOptions::new().read(true).share_mode(0x1 | 0x2 | 0x4).open(&p).unwrap();
        s.write_document(&p, "new", false, Some(v)).unwrap();
        drop(hold);
        assert_eq!(fs::read(&p).unwrap(), b"new");
        assert_eq!(fs::metadata(&p).unwrap().file_attributes() & 0x100, 0);
        let left: Vec<_> = fs::read_dir(t.path()).unwrap().map(|e| e.unwrap().file_name()).collect();
        assert_eq!(left, ["shared.md"]);
    }

    #[cfg(windows)]
    #[test]
    fn read_only_target_is_write_failed() {
        let t = tmp();
        let s = state(t.path());
        let p = put(t.path(), "ro.md", b"keep");
        let v = s.read_document(&p).unwrap().version;
        let mut perm = fs::metadata(&p).unwrap().permissions();
        perm.set_readonly(true);
        fs::set_permissions(&p, perm.clone()).unwrap();
        assert_eq!(s.write_document(&p, "new", false, Some(v)).unwrap_err(), WriteFailed);
        assert_eq!(fs::read(&p).unwrap(), b"keep");
        perm.set_readonly(false);
        fs::set_permissions(&p, perm).unwrap();
    }

    #[test]
    fn korean_folder_and_document_round_trip() {
        let t = tmp();
        let mut s = state(t.path());
        let p = put(t.path(), "한글 폴더\\문서.md", "# 안녕\n".as_bytes());
        let top = s.list_dir(t.path().to_str().unwrap()).unwrap();
        assert_eq!(names(&top), ["한글 폴더"]);
        let inner = s.list_dir(&top[0].path).unwrap();
        assert_eq!(names(&inner), ["문서.md"]);
        let f = s.read_document(&inner[0].path).unwrap();
        assert_eq!((f.text.as_str(), f.relative.as_deref()), ("# 안녕\n", Some("한글 폴더\\문서.md")));
        let v = s.write_document(&inner[0].path, "# 수정\n", false, Some(f.version)).unwrap();
        let g = s.read_document(&p).unwrap();
        assert_eq!((g.text.as_str(), g.version), ("# 수정\n", v));
        let c = s.create_document(&top[0].path, "새 문서", "내용").unwrap();
        assert!(c.path.ends_with("새 문서.md"));
        let r = s.rename_document(&c.path, "바꾼 이름").unwrap();
        assert!(r.path.ends_with("바꾼 이름.md") && r.text == "내용");
    }

    #[test]
    fn nfd_hangul_name_is_listed_and_read_unchanged() {
        let nfd = "\u{1112}\u{1161}\u{11AB}\u{1100}\u{1173}\u{11AF}.md"; // 한글.md, decomposed
        let nfc = "한글.md";
        assert_ne!(nfd, nfc);
        let t = tmp();
        let s = state(t.path());
        put(t.path(), nfd, "본문".as_bytes());
        let got = s.list_dir(t.path().to_str().unwrap()).unwrap();
        assert_eq!(got.len(), 1);
        assert_eq!(got[0].name, nfd, "the name must not be normalized");
        assert_eq!(s.read_document(&got[0].path).unwrap().text, "본문");
        let names_on_disk: Vec<String> = fs::read_dir(t.path()).unwrap().map(|e| e.unwrap().file_name().into_string().unwrap()).collect();
        assert_eq!(names_on_disk, [nfd]);
    }

    #[test]
    fn long_folder_path_behavior() {
        let t = tmp();
        let mut s = state(t.path());
        let mut dir = t.path().to_path_buf();
        while dir.as_os_str().len() < 300 {
            dir.push("x".repeat(40));
        }
        fs::create_dir_all(&dir).unwrap();
        let d = dir.to_str().unwrap().to_string();
        assert!(d.len() > 260);
        s.list_dir(&d).unwrap();
        let c = s.create_document(&d, "긴 경로", "첫 글\n").unwrap();
        assert!(c.path.len() > 260);
        assert_eq!(s.list_dir(&d).unwrap().len(), 1);
        let f = s.read_document(&c.path).unwrap();
        assert_eq!(f.text, "첫 글\n");
        assert_eq!(f.relative.as_deref().map(|r| r.starts_with("x")), Some(true));
        let v = s.write_document(&c.path, "둘째\n", false, Some(f.version)).unwrap();
        assert_eq!(fs::read(&c.path).unwrap(), "둘째\n".as_bytes());
        let r = s.rename_document(&c.path, "이름 바꿈").unwrap();
        assert!(r.path.ends_with("이름 바꿈.md") && r.text == "둘째\n" && r.version.size == v.size);
    }

    #[test]
    fn rename_rules() {
        let t = tmp();
        let mut s = state(t.path());
        let a = put(t.path(), "a.md", b"A");
        put(t.path(), "Taken.md", b"T");
        assert_eq!(s.rename_document(&a, "taken").unwrap_err(), DestinationExists); // differs only by case
        assert_eq!(s.rename_document(&a, "TAKEN.md").unwrap_err(), DestinationExists);
        for bad in ["CON", "a:b", "x.", "", "a/b"] {
            assert_eq!(s.rename_document(&a, bad).unwrap_err(), InvalidName, "{bad:?}");
        }
        assert_eq!(fs::read(t.path().join("Taken.md")).unwrap(), b"T");
        let same = s.rename_document(&a, "a").unwrap();
        assert!(same.path.ends_with("a.md"));
        let b = s.rename_document(&a, " b.md ").unwrap();
        assert!(b.path.ends_with("b.md") && b.text == "A" && !Path::new(&a).exists());
        // the extension is kept as it was
        let mk = put(t.path(), "n.markdown", b"M");
        assert!(s.rename_document(&mk, "m").unwrap().path.ends_with("m.markdown"));
        #[cfg(windows)]
        {
            let c = s.rename_document(&b.path, "B").unwrap(); // case-only change
            assert_eq!(fs::read_dir(t.path()).unwrap().map(|e| e.unwrap().file_name().into_string().unwrap()).filter(|n| n.eq_ignore_ascii_case("b.md")).collect::<Vec<_>>(), ["B.md"]);
            assert!(c.path.ends_with("B.md"));
        }
    }

    #[test]
    fn existing_answers_only_for_allowed_markdown() {
        let t = tmp();
        let root = t.path().join("root");
        fs::create_dir(&root).unwrap();
        let inside = put(&root, "a.md", b"x");
        let outside = put(t.path(), "o.md", b"x");
        let txt = put(&root, "n.txt", b"x");
        let s = state(&root);
        let gone = format!("{}\\gone.md", root.display());
        assert_eq!(s.existing(&[inside.clone(), outside, txt, gone, root.to_string_lossy().into_owned() + "\\sub.md"]), [true, false, false, false, false]);
        assert_eq!(s.existing(&[inside.to_uppercase()]), [cfg!(windows)]); // NTFS ignores case
    }

    #[test]
    fn a_pinned_document_outside_the_folder_keeps_its_grant_after_save() {
        let t = tmp();
        let root = t.path().join("root");
        fs::create_dir(&root).unwrap();
        let pinned = put(t.path(), "pinned.md", b"p");
        let other = put(t.path(), "other.md", b"o");
        let mut s = state(&root);
        s.pins.push(Grant::from_saved(Path::new(&pinned)).unwrap().bind().unwrap());
        let f = s.read_document(&pinned).unwrap();
        assert_eq!((f.text.as_str(), f.relative), ("p", None));
        s.write_document(&pinned, "p2", false, Some(f.version)).unwrap();
        assert_eq!(fs::read(&pinned).unwrap(), b"p2");
        assert_eq!(s.read_document(&pinned).unwrap().text, "p2");
        assert_eq!(s.read_document(&other).unwrap_err(), OutsideFolder);
        assert_eq!(s.list_dir(t.path().to_str().unwrap()).unwrap_err(), OutsideFolder);
    }

    #[test]
    fn a_returning_pin_is_bound_for_existing_or_open_without_reloading_settings() {
        for check_existing_first in [true, false] {
            let t = tmp();
            let root = t.path().join("root");
            fs::create_dir(&root).unwrap();
            let pinned = t.path().join("Pinned.md").to_string_lossy().into_owned();
            let mut state = state(&root);
            state.pins.push(Grant::from_saved(Path::new(&pinned)).unwrap());
            let state = Mutex::new(state);

            assert_eq!(document_snapshot(&state, std::iter::once(pinned.as_str())).existing(&[pinned.clone()]), [false]);
            put(t.path(), "Pinned.md", b"returned");
            if check_existing_first {
                assert_eq!(document_snapshot(&state, std::iter::once(pinned.as_str())).existing(&[pinned.clone()]), [true]);
            } else {
                refresh_pending_pins(&state, std::iter::once(pinned.as_str()));
                assert_eq!(state.lock().unwrap().open_document(&pinned).unwrap().text, "returned");
            }
            assert_eq!(snap(&state).read_document(&pinned).unwrap().text, "returned");
        }
    }

    #[test]
    fn a_completed_rebind_cannot_restore_a_removed_pin() {
        let t = tmp();
        let pinned = put(t.path(), "pin.md", b"pin");
        let rebound = Grant::from_saved(Path::new(&pinned)).unwrap().bind().unwrap();
        let mut s = State::default(); // the pin was removed while its file was being resolved
        s.rebind_pending_pins(vec![rebound]);
        assert_eq!(s.reveal_target(&pinned), Err(OutsideFolder));
    }

    #[test]
    fn rename_only_treats_the_same_canonical_entry_with_a_case_change_as_the_source() {
        let t = tmp();
        let source = t.path().join("Ä.md");
        assert!(same_rename_file(&source, &t.path().join("ä.md"), &source));
        assert!(!same_rename_file(&source, &t.path().join("alias.md"), &source));
        let distinct = t.path().join("ä.md");
        assert!(!same_rename_file(&source, &distinct, &distinct));
    }

    #[test]
    fn unavailable_ids_allow_canonical_folder_and_document_paths() {
        let t = tmp();
        let root = t.path().join("root");
        let inside = put(&root, "inside.md", b"root");
        let pinned = put(t.path(), "Pinned.md", b"pin");
        let peer = put(t.path(), "other.md", b"peer");
        let mut s = State::default();
        s.set_root_with(&root, |_| None).unwrap();
        s.pins.push(Grant {
            path: dunce::canonicalize(&pinned).unwrap(), saved_alias: None,
            binding: GrantBinding::CanonicalPath,
        });

        assert_eq!(s.read_document(&inside).unwrap().text, "root");
        assert_eq!(s.read_document(&pinned).unwrap().text, "pin");
        assert_eq!(s.read_document(&peer), Err(OutsideFolder));
    }

    #[cfg(windows)]
    fn replace_externally(target: &str, text: &[u8]) {
        use std::os::windows::ffi::OsStrExt;
        use windows_sys::Win32::Storage::FileSystem::{MoveFileExW, MOVEFILE_REPLACE_EXISTING};

        let target = Path::new(target);
        let previous = path_id(target).unwrap();
        let temporary = put(target.parent().unwrap(), "external.tmp", text);
        let wide = |p: &Path| p.as_os_str().encode_wide().chain(std::iter::once(0)).collect::<Vec<_>>();
        let temporary = wide(Path::new(&temporary));
        let destination = wide(target);
        let moved = unsafe { MoveFileExW(temporary.as_ptr(), destination.as_ptr(), MOVEFILE_REPLACE_EXISTING) };
        assert_ne!(moved, 0, "{}", io::Error::last_os_error());
        assert_ne!(path_id(target).unwrap(), previous, "replacement must have a different file ID");
    }

    #[cfg(windows)]
    #[test]
    fn external_atomic_replace_preserves_open_and_pinned_document_access() {
        let t = tmp();
        let root = t.path().join("root");
        fs::create_dir(&root).unwrap();
        let pinned = put(t.path(), "Pinned.md", b"before");
        let same_name = put(t.path(), r"elsewhere\Pinned.md", b"different parent");
        let mut s = state(&root);
        s.pins.push(Grant::from_saved(Path::new(&pinned)).unwrap().bind().unwrap());
        let alternate_case = pinned.to_uppercase();
        assert_eq!(s.open_document(&alternate_case).unwrap().text, "before");
        s.pins.clear();
        replace_externally(&pinned, b"external replacement");

        let reloaded = s.read_document(&alternate_case).unwrap();
        assert_eq!(reloaded.text, "external replacement");
        s.write_document(&pinned, "edited after reload", false, Some(reloaded.version)).unwrap();
        assert_eq!(s.read_document(&pinned).unwrap().text, "edited after reload");
        assert_eq!(s.read_document(&same_name), Err(OutsideFolder));
        let grant = s.pin_grant(&pinned).unwrap();
        s.pins.push(grant);
        s.close_document();
        replace_externally(&pinned, b"pinned replacement while closed");
        assert_eq!(s.read_document(&pinned).unwrap().text, "pinned replacement while closed");
    }

    #[test]
    fn set_root_canonicalizes_and_rejects_files() {
        let t = tmp();
        let mut s = State::default();
        let shown = s.set_root(t.path()).unwrap();
        assert_eq!(Path::new(&shown), dunce::canonicalize(t.path()).unwrap());
        assert!(!shown.starts_with(r"\\?\"));
        let f = put(t.path(), "a.md", b"x");
        assert_eq!(s.set_root(Path::new(&f)).unwrap_err(), NotFound);
        assert_eq!(s.set_root(&t.path().join("nope")).unwrap_err(), NotFound);
        assert_eq!(s.root.as_deref().unwrap(), Path::new(&shown), "a failed pick keeps the old Folder");
    }

    #[test]
    fn natural_order() {
        let mut v = vec!["b10", "B2", "a", "b1", "b01", "A 2", "a10", "a9"];
        v.sort_by(|x, y| natural_cmp(x, y));
        assert_eq!(v, ["a", "A 2", "a9", "a10", "b01", "b1", "B2", "b10"]);
    }

    #[test]
    fn reveal_target_only_for_an_existing_document_inside_the_folder_or_pinned() {
        let t = tmp();
        let root = t.path().join("root");
        fs::create_dir(&root).unwrap();
        let inside = put(&root, "sub\\a b, c.md", b"x");
        let outside = put(t.path(), "o.md", b"x");
        let pinned = put(t.path(), "pinned.md", b"x");
        let txt = put(&root, "n.txt", b"x");
        let escape = format!("{}\\..\\o.md", root.display());
        let mut s = state(&root);
        assert_eq!(s.reveal_target(&inside).unwrap(), dunce::canonicalize(&inside).unwrap());
        for p in [&outside, &pinned, &txt, &escape, &root.to_string_lossy().into_owned()] {
            assert_eq!(s.reveal_target(p).unwrap_err(), OutsideFolder, "{p}");
        }
        s.pins.push(Grant::from_saved(Path::new(&pinned)).unwrap().bind().unwrap());
        assert!(s.reveal_target(&pinned).is_ok(), "a pinned Document outside the Folder is the single-Document case");
        assert_eq!(s.reveal_target(&format!("{}\\gone.md", root.display())).unwrap_err(), NotFound);
        assert_eq!(State::default().reveal_target(&inside).unwrap_err(), OutsideFolder, "no Folder open");
        assert_eq!(explorer_select_arg(Path::new(r"C:\n\a b, c.md")).as_deref(), Some(r#"/select,"C:\n\a b, c.md""#));
        assert_eq!(explorer_select_arg(Path::new(r#"C:\n\a".md"#)), None, "a quote would end the quoted argument");
    }

    #[test]
    fn explorer_runs_from_an_absolute_windows_directory() {
        for bad in [None, Some("".into()), Some("Windows".into()), Some(r"..\Windows".into())] {
            assert_eq!(explorer_exe(bad.clone()), None, "{bad:?}");
        }
        #[cfg(windows)]
        assert_eq!(explorer_exe(Some(r"C:\Windows".into())), Some(PathBuf::from(r"C:\Windows\explorer.exe")));
        #[cfg(not(windows))]
        assert_eq!(explorer_exe(Some("/win".into())), Some(PathBuf::from("/win/explorer.exe")));
    }

    #[test]
    fn a_path_outside_every_approved_drive_or_share_is_never_looked_up() {
        use std::cell::Cell;
        let t = tmp();
        let root = t.path().join("root");
        fs::create_dir(&root).unwrap();
        let inside = put(&root, "a.md", b"x");
        let s = state(&root);
        let calls = Cell::new(0);
        let look = |q: &Path| {
            calls.set(calls.get() + 1);
            dunce::canonicalize(q)
        };
        // The approved drive is looked up, as before.
        assert!(s.canon_with(Path::new(&inside), true, NotFound, look).is_ok());
        assert_eq!(calls.get(), 1);
        #[cfg(windows)]
        {
            let other = if scope(&root) == "z:" { r"Y:\x.md" } else { r"Z:\x.md" };
            for p in [r"\\srv\share\x.md", r"\\?\UNC\srv\share\x.md", other, "x.md"] {
                assert_eq!(s.canon_with(Path::new(p), true, NotFound, look), Err(OutsideFolder), "{p}");
            }
            // A pinned Document on another share makes that share (and only it) approved.
            let mut s = s.clone();
            s.pins.push(Grant::from_saved(Path::new(r"\\srv\share\pinned.md")).unwrap());
            assert!(s.in_scope(Path::new(r"\\SRV\Share\other.md"), true));
            assert!(!s.in_scope(Path::new(r"\\srv\share\other.md"), false), "folders only come from the root's share");
            assert!(!s.in_scope(Path::new(r"\\srv\other\x.md"), true));
            assert_eq!(calls.get(), 1, "refused paths never reached the file system");
        }
    }

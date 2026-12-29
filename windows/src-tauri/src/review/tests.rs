    use super::*;
    use serde_json::json;
    use std::collections::HashSet;

    // A non-ASCII profile path breaks some tools, so on Windows temp dirs live under the ASCII path below.
    fn tmp() -> tempfile::TempDir {
        let base = if cfg!(windows) { PathBuf::from(r"C:\km\tmp") } else { std::env::temp_dir() };
        fs::create_dir_all(&base).unwrap();
        tempfile::Builder::new().prefix("r1-").tempdir_in(base).unwrap()
    }

    fn pts(text: &str) -> Vec<RulePoint> {
        rule_points(text, None, &[], &[])
    }
    fn kinds(text: &str) -> Vec<String> {
        pts(text).into_iter().map(|p| p.kind).collect()
    }
    fn triples(points: &[RulePoint]) -> Vec<(String, String, String)> {
        points.iter().map(|p| (p.kind.clone(), p.heading.clone().unwrap_or_default(), p.quote.clone())).collect()
    }
    fn tr(kind: &str, heading: &str, quote: &str) -> (String, String, String) {
        (kind.into(), heading.into(), quote.into())
    }
    fn doc(name: &str) -> PathBuf {
        PathBuf::from(if cfg!(windows) { r"C:\docs" } else { "/docs" }).join(name)
    }
    fn agent(quote: &str) -> AgentPoint {
        AgentPoint { heading: None, quote: quote.into(), note: None, agent: None, session: None }
    }
    fn open(s: &mut ReviewState, dir: &Path, p: &Path, text: &str) -> OpenedReview {
        s.open_at(dir, p, text, 1).unwrap()
    }
    fn unchecked(s: &Status) -> Vec<(Source, &str, &str)> {
        s.points.iter().filter(|p| p.checked_at.is_none()).map(|p| (p.source, p.kind.as_str(), p.quote.as_str())).collect()
    }

    // ----- rules: the Mac's ReviewRulesTests -----

    #[test]
    fn heading_kinds_match_whole_ascii_words_and_korean_substrings() {
        assert!(pts("## Context\n본문").is_empty());
        assert!(pts("## CONTEXTS\n본문").is_empty());
        for (h, k) in [
            ("결정", "decision"),
            ("Risks", "warning"),
            ("주의 사항", "warning"),
            ("Error", "failure"),
            ("Next steps", "next"),
            ("TODO", "next"),
            ("할 일", "next"),
            ("후속", "next"),
        ] {
            assert_eq!(kinds(&format!("## {h}\n항목")), [k], "{h}");
        }
    }

    #[test]
    fn sections_yield_first_content_line_with_markers_stripped() {
        let p = pts("## 경고\n- \n- 실제 내용");
        assert_eq!(p.len(), 1);
        assert_eq!(p[0].quote, "실제 내용");
        assert_eq!(pts("## 다음\n1. 첫 단계")[0].quote, "첫 단계");
        // An empty section yields no point.
        assert_eq!(kinds("## 경고\n## 결정\n내용"), ["decision"]);
    }

    #[test]
    fn frontmatter_and_fenced_code_are_skipped() {
        assert!(pts("---\ntitle: 결정\n경고: 내용\n---\n\n```\n## 경고\n코드 안 문장\n```").is_empty());
    }

    #[test]
    fn tasks_collected_with_nearest_heading() {
        let p = pts("## 준비\n소개\n- [ ] 준비 작업\n- [x] 끝난 작업\n* [ ] 별표 작업");
        assert_eq!(triples(&p), [tr("task", "준비", "준비 작업"), tr("task", "준비", "별표 작업")]);
    }

    #[test]
    fn changed_paragraphs_come_from_snapshot_diff() {
        let snapshot = "첫 문단\n\n둘째 문단";
        let text = "첫 문단\n\n둘째 문단\n\n## 새 제목\n\n셋째 문단";
        let p = rule_points(text, Some(snapshot), &[], &[]);
        assert_eq!(triples(&p), [tr("changed", "새 제목", "셋째 문단")]);
        assert!(rule_points(text, Some(text), &[], &[]).is_empty());
    }

    #[test]
    fn a_long_unchanged_document_flags_only_the_changed_paragraph() {
        let snapshot: String = (0..4000).map(|i| format!("문단 {i}의 내용입니다.\n둘째 줄 {i}\n\n")).collect();
        let text = snapshot.replace("문단 1234의 내용입니다.", "문단 1234를 고쳤습니다.");
        let changed: Vec<_> = rule_points(&text, Some(&snapshot), &[], &[]).into_iter().filter(|p| p.kind == "changed").collect();
        assert_eq!(changed.len(), 1);
        assert_eq!(changed[0].quote, "문단 1234를 고쳤습니다.");
        assert!(paragraph_keys("a\n  b  \n\n\nc").into_iter().all(|k| "a\n  b  \n\n\nc".contains(k)));
    }

    #[test]
    fn changed_paragraphs_overlapping_an_agent_quote_are_skipped() {
        let text = "첫 문단\n\n겹치는 **문단**입니다. 뒤 문장.\n\n- [ ] 긴 인용에 든 작업\n\n겹치지 않는 문단";
        // An agent quote inside a changed paragraph, markers aside, or one that spans a whole paragraph.
        let covering = vec!["겹치는 문단입니다.".to_string(), "앞 문장. 긴 인용에 든 작업 뒷 문장.".to_string()];
        let changed = |c: &[String]| -> Vec<String> {
            rule_points(text, Some("첫 문단"), &[], c).into_iter().filter(|p| p.kind == "changed").map(|p| p.quote).collect()
        };
        assert_eq!(changed(&covering), ["겹치지 않는 문단"]);
        assert_eq!(changed(&[]).len(), 3);
    }

    #[test]
    fn short_overlaps_do_not_hide_changed_paragraphs() {
        let text = "첫 문단\n\n새로 쓴 문단에도 없음이 들어 있습니다.\n\n없음";
        let covering = vec!["없음".to_string(), "아주 길게 쓰인 에이전트 인용 문장 없음 그리고 더 이어지는 말".to_string()];
        let quotes: Vec<_> = rule_points(text, Some("첫 문단"), &[], &covering).into_iter().map(|p| p.quote).collect();
        assert_eq!(quotes, ["새로 쓴 문단에도 없음이 들어 있습니다.", "없음"]);
    }

    #[test]
    fn links_and_images_read_as_their_text() {
        for (markdown, shown) in [
            ("[a](u)", "a"),
            ("![alt](img.png)", "alt"),
            ("a [](u) b", "a b"),
            ("[두 줄\n이름](u)", "두 줄 이름"),
            ("[a](u)[b](v)", "ab"),
            ("[a](u) 뒤 [b](v) ]( )", "a 뒤 b ]( )"),
            ("!![a](u) ! [b](v) ![c]", "!a ! b ![c]"),
            // Brackets do not nest: a text ends at the first `]`, a target at the first `)`.
            ("[a [b] c](u)", "[a [b] c](u)"),
            ("[[a](u)](v)", "[a](v)"),
            ("[ [a](u)", "[a"),
            ("[z] [y](u)", "[z] y"),
            ("[a](x [b](y)", "a"),
            // A backslash escapes nothing.
            ("\\[a](u)", "\\a"),
            ("[a\\](u)", "a\\"),
            ("[a](u\\)v)", "av)"),
            // Unclosed or incomplete links stay as they are.
            ("[", "["),
            ("![", "!["),
            ("[a", "[a"),
            ("[a](u", "[a](u"),
            ("[a] (u)", "[a] (u)"),
            ("[[[a](u", "[[[a](u"),
            ("[a] [b](", "[a] [b]("),
        ] {
            assert_eq!(plain(markdown), shown, "{markdown}");
        }
    }

    #[test]
    fn many_open_brackets_are_read_in_one_pass() {
        let unclosed = "[".repeat(200_000);
        let untargeted = "[".repeat(100_000) + "](" + &"a".repeat(100_000);
        let started = std::time::Instant::now();
        assert_eq!(plain(&unclosed), unclosed);
        assert_eq!(plain(&untargeted), untargeted);
        // One scan per `[` takes minutes here. The limit is loose so that a slow machine stays under it.
        assert!(started.elapsed() < std::time::Duration::from_secs(30), "{:?}", started.elapsed());
    }

    #[test]
    fn order_cap_and_quote_trim() {
        let long = "가".repeat(300);
        let text = format!("## 할 일\n- [ ] 작업\n## 경고\n{long}\n## 결정\n내용\n## 오류\n내용\n## 다음\n내용");
        let p = pts(&text);
        assert_eq!(p.iter().map(|p| p.kind.as_str()).collect::<Vec<_>>(), ["failure", "warning", "decision", "next", "task"]);
        assert_eq!(p[1].quote.chars().count(), 200);
        let many = (1..=25).map(|i| format!("- [ ] 항목 {i}")).collect::<Vec<_>>().join("\n");
        assert_eq!(pts(&many).len(), 20);
    }

    #[test]
    fn checked_points_are_skipped() {
        let checked = [RulePoint { kind: "warning".into(), heading: Some("경고".into()), quote: "조심".into(), body: None }];
        assert!(rule_points("## 경고\n조심", None, &checked, &[]).is_empty());
        assert_eq!(pts("## 경고\n조심").len(), 1);
    }

    #[test]
    fn duplicate_open_points_stay_across_and_within_kinds_and_only_a_checked_triple_hides_its_kind() {
        // A new section's first paragraph is both a changed paragraph and the section's rule point: both stay open.
        let p = rule_points("## 경고\n조심", Some(""), &[], &[]);
        assert_eq!(triples(&p), [tr("changed", "경고", "조심"), tr("warning", "경고", "조심")]);
        // The same quote twice in one kind keeps both points.
        let p = pts("## 준비\n- [ ] 같은 작업\n- [ ] 같은 작업");
        assert_eq!(triples(&p), [tr("task", "준비", "같은 작업"), tr("task", "준비", "같은 작업")]);
        // The same short quote under another heading is another finding.
        let p = pts("## 경고\n조심\n## 결정\n조심");
        assert_eq!(triples(&p), [tr("warning", "경고", "조심"), tr("decision", "결정", "조심")]);
        // A checked warning hides only the warning, not the changed paragraph with the same quote.
        let checked = [RulePoint { kind: "warning".into(), heading: Some("경고".into()), quote: "조심".into(), body: None }];
        let p = rule_points("## 경고\n조심", Some(""), &checked, &[]);
        assert_eq!(triples(&p), [tr("changed", "경고", "조심")]);
        let p = rule_points("## 경고\n조심\n새 문장", Some("## 경고\n조심\n이전 문장"), &checked, &[]);
        assert_eq!(triples(&p), [tr("changed", "경고", "조심")]);
    }

    #[test]
    fn duplicate_points_persist_with_their_own_ids_and_completion_closes_them_for_good() {
        let t = tmp();
        let p = doc("a.md");
        let mut s = ReviewState::default();
        let id = open(&mut s, t.path(), &p, "기존 문단").document_id;
        s.apply_at(t.path(), id, Action::Complete { text: "기존 문단".into() }, 5).unwrap();
        let text = "기존 문단\n\n## 결정\n선택\n\n## 준비\n- [ ] 같은 작업\n- [ ] 같은 작업";
        let st = open(&mut s, t.path(), &p, text).status;
        assert_eq!(
            unchecked(&st),
            [
                (Source::Rule, "changed", "선택"),
                (Source::Rule, "changed", "- [ ] 같은 작업"),
                (Source::Rule, "decision", "선택"),
                (Source::Rule, "task", "같은 작업"),
                (Source::Rule, "task", "같은 작업"),
            ]
        );
        let ids: HashSet<u32> = st.points.iter().map(|p| p.id).collect();
        assert_eq!(ids.len(), 5, "same-kind duplicates are separate points");
        assert_eq!(status_of(t.path(), &p).unwrap(), st, "all of them persist");

        // A reopen of unchanged text keeps every id and writes nothing.
        let file = record_file(t.path(), &p);
        let bytes = fs::read(&file).unwrap();
        assert_eq!(ReviewState::default().open_at(t.path(), &p, text, 9).unwrap().status, st);
        assert_eq!(fs::read(&file).unwrap(), bytes);

        // 검토 완료 checks them all; reopening the same text opens nothing new.
        let id = s.active.as_ref().unwrap().0;
        s.apply_at(t.path(), id, Action::Complete { text: text.into() }, 6).unwrap();
        let bytes = fs::read(&file).unwrap();
        let again = ReviewState::default().open_at(t.path(), &p, text, 9).unwrap().status;
        assert!(unchecked(&again).is_empty());
        assert_eq!(again.points.len(), 5);
        assert_eq!(fs::read(&file).unwrap(), bytes);
    }

    #[test]
    fn crlf_and_bom_read_like_lf() {
        let lf = "## 경고\n조심\n\n- [ ] 작업\n\n새 문단";
        let crlf = format!("\u{feff}{}", lf.replace('\n', "\r\n"));
        assert_eq!(pts(&crlf), pts(lf));
        assert_eq!(rule_points(&crlf, Some(lf), &[], &[]), rule_points(lf, Some(lf), &[], &[]));
        assert_eq!(rule_points(lf, Some(&crlf), &[], &[]), rule_points(lf, Some(lf), &[], &[]));
        assert_eq!(pts("---\r\ntitle: x\r\n---\r\n## 경고\r\n조심")[0].quote, "조심");
    }

    // ----- store -----

    #[test]
    fn hash_is_fnv1a_64() {
        assert_eq!(fnv1a(b""), 0xcbf2_9ce4_8422_2325);
        assert_eq!(fnv1a(b"a"), 0xaf63_dc4c_8601_ec8c);
        assert_eq!(fnv1a(b"foobar"), 0x8594_4171_f739_67e8);
    }

    #[test]
    fn json_shapes_are_camel_case_and_actions_are_tagged() {
        let t = tmp();
        let mut s = ReviewState::default();
        let opened = open(&mut s, t.path(), &doc("a.md"), "## 경고\n조심");
        let v = serde_json::to_value(&opened).unwrap();
        assert_eq!(v["documentId"], 1);
        assert_eq!(v["status"]["completedAt"], Value::Null);
        let p = &v["status"]["points"][0];
        assert_eq!((p["source"].clone(), p["kind"].clone(), p["heading"].clone(), p["quote"].clone()), (json!("rule"), json!("warning"), json!("경고"), json!("조심")));
        for k in ["id", "note", "checkedAt", "checkedBy", "comment"] {
            assert!(p.get(k).is_some(), "{k}");
        }
        for (j, a) in [
            (json!({"type": "check", "id": 3}), Action::Check { id: 3 }),
            (json!({"type": "uncheck", "id": 3}), Action::Uncheck { id: 3 }),
            (json!({"type": "comment", "id": 3, "comment": "x"}), Action::Comment { id: 3, comment: "x".into() }),
            (json!({"type": "complete", "text": "t"}), Action::Complete { text: "t".into() }),
        ] {
            assert_eq!(serde_json::from_value::<Action>(j).unwrap(), a);
        }
    }

    #[test]
    fn round_trip_survives_a_new_session_and_an_unchanged_reopen_writes_nothing() {
        let t = tmp();
        let p = doc("a.md");
        let text = "## 경고\n조심\n## 결정\n선택";
        let first = open(&mut ReviewState::default(), t.path(), &p, text);
        assert_eq!(first.status.points.len(), 2);
        let file = record_file(t.path(), &p);
        let bytes = fs::read(&file).unwrap();
        assert_eq!(status_of(t.path(), &p).unwrap(), first.status);

        let mut later = ReviewState::default();
        let again = later.open_at(t.path(), &p, text, 99).unwrap();
        assert_eq!(again.status, first.status, "same ids and times");
        assert_eq!(fs::read(&file).unwrap(), bytes);
        let v: Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!((v["version"].clone(), v["path"].clone()), (json!(1), json!(p.to_string_lossy())));
        assert!(!fs::read_dir(t.path().join("reviews")).unwrap().flatten().any(|e| e.file_name().to_string_lossy().contains("bak")));
    }

    #[test]
    fn nothing_to_review_creates_no_file_and_read_status_writes_nothing() {
        let t = tmp();
        let p = doc("a.md");
        assert_eq!(status_of(t.path(), &p).unwrap(), Status::default());
        open(&mut ReviewState::default(), t.path(), &p, "그냥 본문");
        assert!(!t.path().join("reviews").exists());
    }

    #[test]
    fn corrupt_and_future_files_read_empty_and_are_backed_up_once_before_the_first_write() {
        let p = doc("a.md");
        let future = json!({"version": 2, "path": p.to_string_lossy(), "points": "new shape", "keep": [1, 2]}).to_string();
        for orig in [b"{ not json".to_vec(), future.into_bytes(), br#"{"version":1,"path":"x","points":[{"id":"no"}]}"#.to_vec()] {
            let t = tmp();
            let file = record_file(t.path(), &p);
            fs::create_dir_all(file.parent().unwrap()).unwrap();
            fs::write(&file, &orig).unwrap();
            assert_eq!(status_of(t.path(), &p).unwrap(), Status::default());
            let mut s = ReviewState::default();
            // Nothing to change: the file stays as it is.
            open(&mut s, t.path(), &p, "본문");
            assert_eq!(fs::read(&file).unwrap(), orig);

            let id = open(&mut s, t.path(), &p, "## 경고\n조심").document_id;
            let baks: Vec<_> = fs::read_dir(file.parent().unwrap()).unwrap().flatten().filter(|e| e.file_name().to_string_lossy().contains(".bak-")).collect();
            assert_eq!(baks.len(), 1);
            assert_eq!(fs::read(baks[0].path()).unwrap(), orig);
            assert_eq!(parse(&fs::read(&file).unwrap()).unwrap().points.len(), 1);
            // Ours now: no second backup.
            s.apply_at(t.path(), id, Action::Check { id: 1 }, 5).unwrap();
            assert_eq!(fs::read_dir(file.parent().unwrap()).unwrap().flatten().filter(|e| e.file_name().to_string_lossy().contains(".bak-")).count(), 1);
        }
    }

    #[test]
    fn unknown_fields_at_any_nesting_are_backed_up_before_they_are_dropped() {
        let p = doc("a.md");
        for (field, patch) in [("top", 0), ("point", 1), ("completion", 2)] {
            let t = tmp();
            let mut s = ReviewState::default();
            let id = open(&mut s, t.path(), &p, "## 경고\n조심").document_id;
            s.apply_at(t.path(), id, Action::Complete { text: "snap".into() }, 7).unwrap();
            let file = record_file(t.path(), &p);
            let mut v: Value = serde_json::from_slice(&fs::read(&file).unwrap()).unwrap();
            match patch {
                0 => v["future"] = json!(1),
                1 => v["points"][0]["future"] = json!({"a": 1}),
                _ => v["completion"]["future"] = json!(true),
            }
            let orig = serde_json::to_vec(&v).unwrap();
            fs::write(&file, &orig).unwrap();
            assert_eq!(status_of(t.path(), &p).unwrap().points.len(), 1, "{field}");

            s.apply_at(t.path(), id, Action::Uncheck { id: 1 }, 8).unwrap();
            let baks: Vec<_> = fs::read_dir(file.parent().unwrap()).unwrap().flatten().filter(|e| e.file_name().to_string_lossy().contains(".bak-")).collect();
            assert_eq!(baks.len(), 1, "{field}");
            assert_eq!(fs::read(baks[0].path()).unwrap(), orig, "{field}");
            assert!(!String::from_utf8(fs::read(&file).unwrap()).unwrap().contains("future"), "{field}");
        }
    }

    #[test]
    fn a_file_of_another_path_is_rejected_and_never_overwritten() {
        let t = tmp();
        let (a, b) = (doc("a.md"), doc("b.md"));
        let file = record_file(t.path(), &a);
        fs::create_dir_all(file.parent().unwrap()).unwrap();
        let orig = json!({"version": 1, "path": b.to_string_lossy(), "points": []}).to_string();
        fs::write(&file, &orig).unwrap();
        assert_eq!(status_of(t.path(), &a), Err(FileError::WriteFailed));
        let mut s = ReviewState::default();
        assert_eq!(s.open_at(t.path(), &a, "## 경고\n조심", 1).unwrap_err(), FileError::WriteFailed);
        assert_eq!(fs::read_to_string(&file).unwrap(), orig);
        assert_eq!(fs::read_dir(file.parent().unwrap()).unwrap().count(), 1);
    }

    #[test]
    fn checks_split_user_from_completion_and_comments_keep_the_check_time() {
        let t = tmp();
        let p = doc("a.md");
        let text = "## 경고\n조심\n## 결정\n선택";
        let mut s = ReviewState::default();
        let id = open(&mut s, t.path(), &p, text).document_id;
        let st = s.apply_at(t.path(), id, Action::Comment { id: 1, comment: "  봤음 \n".into() }, 100).unwrap().unwrap();
        assert_eq!((st.points[0].checked_at, st.points[0].checked_by, st.points[0].comment.as_deref()), (Some(100), Some(CheckedBy::User), Some("봤음")));
        // A plain re-check keeps the time and clears the comment, as the Mac's checkPoint(comment: nil).
        let st = s.apply_at(t.path(), id, Action::Check { id: 1 }, 150).unwrap().unwrap();
        assert_eq!((st.points[0].checked_at, st.points[0].comment.clone()), (Some(100), None));

        let st = s.apply_at(t.path(), id, Action::Complete { text: text.into() }, 1000).unwrap().unwrap();
        assert_eq!(st.completed_at, Some(1000));
        let by: Vec<_> = st.points.iter().map(|p| (p.kind.as_str(), p.checked_at, p.checked_by)).collect();
        assert_eq!(by, [("warning", Some(100), Some(CheckedBy::User)), ("decision", Some(1000), Some(CheckedBy::Completion))]);

        let st = s.apply_at(t.path(), id, Action::Comment { id: 2, comment: "나중에".into() }, 2000).unwrap().unwrap();
        assert_eq!((st.points[1].checked_at, st.points[1].checked_by, st.points[1].comment.as_deref()), (Some(1000), Some(CheckedBy::User), Some("나중에")));
        // An empty comment is a plain check.
        let st = s.apply_at(t.path(), id, Action::Comment { id: 2, comment: " \n".into() }, 2100).unwrap().unwrap();
        assert_eq!(st.points[1].comment, None);

        let st = s.apply_at(t.path(), id, Action::Uncheck { id: 2 }, 3000).unwrap().unwrap();
        assert_eq!((st.points[1].checked_at, st.points[1].checked_by, st.points[1].comment.clone()), (None, None, None));
        assert_eq!(st.completed_at, Some(1000), "uncheck does not undo 검토 완료");
        assert_eq!(status_of(t.path(), &p).unwrap(), st);
    }

    #[test]
    fn checked_points_survive_a_reopen_and_are_not_regenerated() {
        let t = tmp();
        let p = doc("a.md");
        let text = "## 경고\n첫 경고\n## 결정\n첫 결정";
        let mut s = ReviewState::default();
        let id = open(&mut s, t.path(), &p, text).document_id;
        s.apply_at(t.path(), id, Action::Check { id: 1 }, 5).unwrap();
        let st = open(&mut s, t.path(), &p, text).status;
        let view: Vec<_> = st.points.iter().map(|p| (p.kind.as_str(), p.checked_at.is_some())).collect();
        assert_eq!(view, [("warning", true), ("decision", false)]);
    }

    #[test]
    fn changed_paragraphs_since_completion_and_the_snapshot_stays_raw() {
        let t = tmp();
        let p = doc("a.md");
        let mut s = ReviewState::default();
        let id = open(&mut s, t.path(), &p, "기존 문단").document_id;
        let raw = "\u{feff}기존 문단\r\n";
        s.apply_at(t.path(), id, Action::Complete { text: raw.into() }, 5).unwrap();
        assert_eq!(parse(&fs::read(record_file(t.path(), &p)).unwrap()).unwrap().completion.unwrap().snapshot, raw);

        let edited = "기존 문단\n\n새로 추가된 문단";
        let st = open(&mut s, t.path(), &p, edited).status;
        assert_eq!(unchecked(&st), [(Source::Rule, "changed", "새로 추가된 문단")]);
        let id = s.active.as_ref().unwrap().0;
        s.apply_at(t.path(), id, Action::Check { id: st.points.last().unwrap().id }, 6).unwrap();
        assert!(unchecked(&open(&mut s, t.path(), &p, edited).status).is_empty());
        // The snapshot only comes from 검토 완료: a read never exposes it.
        assert!(!serde_json::to_string(&status_of(t.path(), &p).unwrap()).unwrap().contains("기존"));
    }

    #[test]
    fn a_paragraph_edited_again_below_its_first_line_comes_back() {
        let (one, two) = ("첫 줄\n1차 수정", "첫 줄\n2차 수정");
        let changed = [(Source::Rule, "changed", "첫 줄")];
        let mut rec = Record::new("a.md".into());
        rec.act(Action::Complete { text: "기존 문단".into() }, 10).unwrap();
        rec.refresh_rules(one, 11);
        let id = rec.points[0].id;
        rec.act(Action::Check { id }, 20).unwrap();
        rec.refresh_rules(one, 21);
        assert!(unchecked(&rec.status()).is_empty());
        // Checked one by one, no 검토 완료 since.
        rec.refresh_rules(two, 22);
        assert_eq!(unchecked(&rec.status()), changed);
        // Checked by 검토 완료: the next edit, even back to a paragraph checked earlier, is a change again.
        rec.act(Action::Complete { text: two.into() }, 30).unwrap();
        rec.refresh_rules(two, 31);
        assert!(unchecked(&rec.status()).is_empty());
        rec.refresh_rules(one, 32);
        assert_eq!(unchecked(&rec.status()), changed);
    }

    #[test]
    fn a_checked_change_stored_without_its_paragraph_hides_it_until_the_next_completion() {
        let (one, two) = ("첫 줄\n1차 수정", "첫 줄\n2차 수정");
        let mut rec = Record::new("a.md".into());
        rec.act(Action::Complete { text: "기존 문단".into() }, 10).unwrap();
        rec.refresh_rules(one, 11);
        let id = rec.points[0].id;
        rec.act(Action::Check { id }, 20).unwrap();
        rec.points[0].body = None;
        rec.refresh_rules(one, 21);
        assert!(unchecked(&rec.status()).is_empty());
        rec.act(Action::Complete { text: one.into() }, 30).unwrap();
        rec.refresh_rules(two, 31);
        assert_eq!(unchecked(&rec.status()), [(Source::Rule, "changed", "첫 줄")]);
    }

    #[test]
    fn agent_points_come_first_suppress_other_rules_and_keep_changed_paragraphs() {
        let t = tmp();
        let p = doc("a.md");
        let base = "기존 문단\n\n## 경고\n조심";
        let mut s = ReviewState::default();
        let id = open(&mut s, t.path(), &p, "기존 문단").document_id;
        s.apply_at(t.path(), id, Action::Complete { text: base.into() }, 5).unwrap();
        let id = open(&mut s, t.path(), &p, base).document_id;
        let text = format!("{base}\n\n새로 추가된 문단");
        let st = s.add_agent_points_at(t.path(), id, &text, vec![agent("에이전트가 찾은 문장")], 6).unwrap().unwrap();
        // The warning rule point stays replaced; the paragraph changed since 검토 완료 is added.
        assert_eq!(unchecked(&st), [(Source::Agent, "agent", "에이전트가 찾은 문장"), (Source::Rule, "changed", "새로 추가된 문단")]);
        // Reopening regenerates nothing twice, and the agent point survives.
        let st = open(&mut s, t.path(), &p, &text).status;
        assert_eq!(unchecked(&st).len(), 2);
    }

    #[test]
    fn a_changed_paragraph_covered_by_an_agent_quote_is_not_added_twice() {
        let t = tmp();
        let p = doc("a.md");
        let mut s = ReviewState::default();
        let id = open(&mut s, t.path(), &p, "기존 문단").document_id;
        s.apply_at(t.path(), id, Action::Complete { text: "기존 문단".into() }, 5).unwrap();
        let id = open(&mut s, t.path(), &p, "기존 문단").document_id;
        let text = "기존 문단\n\n겹치는 **문단**입니다. 뒤 문장.\n\n겹치지 않는 문단";
        let st = s.add_agent_points_at(t.path(), id, text, vec![agent("겹치는 문단입니다.")], 6).unwrap().unwrap();
        assert_eq!(unchecked(&st), [(Source::Agent, "agent", "겹치는 문단입니다."), (Source::Rule, "changed", "겹치지 않는 문단")]);
    }

    #[test]
    fn changed_points_fill_only_the_slots_agent_points_leave_under_the_cap() {
        let t = tmp();
        let p = doc("a.md");
        let mut s = ReviewState::default();
        let id = open(&mut s, t.path(), &p, "기존 문단").document_id;
        s.apply_at(t.path(), id, Action::Complete { text: "기존 문단".into() }, 5).unwrap();
        let id = open(&mut s, t.path(), &p, "기존 문단").document_id;
        let text = format!("기존 문단\n\n{}", (1..=5).map(|i| format!("바뀐 문단 {i}")).collect::<Vec<_>>().join("\n\n"));
        let st = s.add_agent_points_at(t.path(), id, &text, (1..=18).map(|i| agent(&format!("에이전트 문장 {i}"))).collect(), 6).unwrap().unwrap();
        let open_points = unchecked(&st);
        assert_eq!(open_points.len(), 20);
        assert_eq!(open_points.iter().filter(|p| p.0 == Source::Agent).count(), 18);
        assert_eq!(open_points.iter().filter(|p| p.1 == "changed").map(|p| p.2).collect::<Vec<_>>(), ["바뀐 문단 1", "바뀐 문단 2"]);
        assert!(open_points[..18].iter().all(|p| p.0 == Source::Agent), "agent first");
    }

    #[test]
    fn agent_points_are_deduplicated_capped_and_checked_ones_stay() {
        let t = tmp();
        let p = doc("a.md");
        let mut s = ReviewState::default();
        let id = open(&mut s, t.path(), &p, "## 경고\n조심").document_id;
        let new = |q: &str| AgentPoint { heading: Some(" 제목 ".into()), quote: format!(" {q} "), note: Some("메모".into()), agent: None, session: None };
        let st = s.add_agent_points_at(t.path(), id, "## 경고\n조심", vec![new("같은 문장"), new("같은 문장"), agent("  "), agent("다른 문장")], 6).unwrap().unwrap();
        assert_eq!(unchecked(&st), [(Source::Agent, "agent", "같은 문장"), (Source::Agent, "agent", "다른 문장")]);
        assert_eq!((st.points[0].heading.as_deref(), st.points[0].note.as_deref()), (Some("제목"), Some("메모")));

        // A checked agent point stays; the same point sent again opens a new one, and a repeat of that is dropped.
        s.apply_at(t.path(), id, Action::Comment { id: st.points[0].id, comment: "ok".into() }, 7).unwrap();
        for at in [8, 9] {
            let st = s.add_agent_points_at(t.path(), id, "본문", vec![new("같은 문장")], at).unwrap().unwrap();
            assert_eq!(st.points.iter().filter(|p| p.quote == "같은 문장").count(), 2);
            assert_eq!(st.points[0].comment.as_deref(), Some("ok"));
        }

        // Never more than 20 open points, however many the agent sends.
        let st = s.add_agent_points_at(t.path(), id, "본문", (1..=30).map(|i| agent(&format!("문장 {i}"))).collect(), 9).unwrap().unwrap();
        assert_eq!(unchecked(&st).len(), 20);
        assert_eq!(st.points.iter().filter(|p| p.checked_at.is_some()).count(), 1);
        // A full set leaves no room, and sending again writes nothing.
        let file = record_file(t.path(), &p);
        let bytes = fs::read(&file).unwrap();
        s.add_agent_points_at(t.path(), id, "본문", vec![agent("한 개 더")], 10).unwrap();
        assert_eq!(fs::read(&file).unwrap(), bytes);
    }

    #[test]
    fn distinct_documents_keep_distinct_records_and_ids_by_document() {
        let t = tmp();
        let (a, b) = (doc("a.md"), doc("b.md"));
        let mut s = ReviewState::default();
        let ida = open(&mut s, t.path(), &a, "## 경고\n조심 A").document_id;
        let idb = open(&mut s, t.path(), &b, "## 경고\n조심 B").document_id;
        assert_ne!(record_file(t.path(), &a), record_file(t.path(), &b));
        assert_ne!(ida, idb);
        assert_eq!(unchecked(&status_of(t.path(), &a).unwrap()), [(Source::Rule, "warning", "조심 A")]);
        assert_eq!(unchecked(&status_of(t.path(), &b).unwrap()), [(Source::Rule, "warning", "조심 B")]);
        // Attaching B made A's session stale: no write, no answer.
        let before = fs::read(record_file(t.path(), &a)).unwrap();
        assert_eq!(s.apply_at(t.path(), ida, Action::Check { id: 1 }, 5).unwrap(), None);
        assert_eq!(s.add_agent_points_at(t.path(), ida, "x", vec![agent("y")], 5).unwrap(), None);
        assert_eq!(fs::read(record_file(t.path(), &a)).unwrap(), before);
        assert!(s.apply_at(t.path(), idb, Action::Check { id: 1 }, 5).unwrap().is_some());
    }

    #[test]
    fn every_attach_issues_a_fresh_id_and_old_ones_do_nothing() {
        let t = tmp();
        let p = doc("a.md");
        let text = "## 경고\n조심";
        let mut s = ReviewState::default();
        let first = open(&mut s, t.path(), &p, text).document_id;
        let second = open(&mut s, t.path(), &p, text).document_id;
        assert_ne!(first, second);
        let file = record_file(t.path(), &p);
        let before = fs::read(&file).unwrap();
        assert_eq!(s.apply_at(t.path(), first, Action::Check { id: 1 }, 5).unwrap(), None);
        assert_eq!(s.apply_at(t.path(), 0, Action::Complete { text: "x".into() }, 5).unwrap(), None);
        assert_eq!(fs::read(&file).unwrap(), before);
        // An unknown point id changes nothing either.
        let st = s.apply_at(t.path(), second, Action::Check { id: 99 }, 5).unwrap().unwrap();
        assert_eq!(unchecked(&st).len(), 1);
        assert_eq!(fs::read(&file).unwrap(), before);
        assert_eq!(s.apply_at(t.path(), second, Action::Check { id: 1 }, 5).unwrap().unwrap().points[0].checked_at, Some(5));
    }

    #[test]
    fn a_failed_attach_keeps_the_current_session() {
        let t = tmp();
        let (a, b) = (doc("a.md"), doc("b.md"));
        let mut s = ReviewState::default();
        let ida = open(&mut s, t.path(), &a, "## 경고\n조심").document_id;
        let file = record_file(t.path(), &b);
        fs::create_dir_all(file.parent().unwrap()).unwrap();
        fs::write(&file, json!({"version": 1, "path": "elsewhere"}).to_string()).unwrap();
        assert!(s.open_at(t.path(), &b, "x", 1).is_err());
        assert!(s.apply_at(t.path(), ida, Action::Check { id: 1 }, 5).unwrap().is_some());
    }

    #[test]
    fn only_unchecked_agent_points_deduplicate_after_a_user_or_bulk_check() {
        let t = tmp();
        let p = doc("a.md");
        let mut s = ReviewState::default();
        let id = open(&mut s, t.path(), &p, "본문").document_id;
        let send = |s: &ReviewState, at| s.add_agent_points_at(t.path(), id, "본문", vec![agent("같은 문장")], at).unwrap().unwrap();
        let counts = |st: &Status| (st.points.len(), unchecked(st).len());
        let st = send(&s, 1);
        assert_eq!(counts(&st), (1, 1));
        // Checked by the person: the same point opens a new one; the next repeat is suppressed.
        s.apply_at(t.path(), id, Action::Check { id: st.points[0].id }, 2).unwrap();
        assert_eq!(counts(&send(&s, 3)), (2, 1));
        assert_eq!(counts(&send(&s, 4)), (2, 1));
        // Checked in bulk by 검토 완료: same again.
        let st = s.apply_at(t.path(), id, Action::Complete { text: "본문".into() }, 5).unwrap().unwrap();
        assert_eq!(unchecked(&st).len(), 0);
        assert_eq!(counts(&send(&s, 6)), (3, 1));
        assert_eq!(counts(&send(&s, 7)), (3, 1));
    }

    // ----- case-insensitive keys and earlier builds' records -----

    #[test]
    fn the_record_key_ignores_case() {
        let d = Path::new("data");
        assert_eq!(record_file(d, &doc("Report.md")), record_file(d, &doc("REPORT.MD")));
        assert_ne!(record_file(d, &doc("a.md")), record_file(d, &doc("b.md")));
    }

    #[test]
    fn case_aliases_share_one_record_and_the_stored_spelling_follows_the_latest() {
        let t = tmp();
        let (upper, lower) = (doc("Report.md"), doc("report.md"));
        let mut s = ReviewState::default();
        let first = open(&mut s, t.path(), &upper, "## 경고\n조심").status;
        let file = record_file(t.path(), &upper);
        assert_eq!(status_of(t.path(), &lower).unwrap(), first);
        // Opening under the other spelling keeps ids and times, and rewrites the stored path once.
        let again = s.open_at(t.path(), &lower, "## 경고\n조심", 99).unwrap().status;
        assert_eq!(again, first);
        assert_eq!(parse(&fs::read(&file).unwrap()).unwrap().path, lower.to_string_lossy());
        assert_eq!(fs::read_dir(t.path().join("reviews")).unwrap().count(), 1);
        let bytes = fs::read(&file).unwrap();
        s.open_at(t.path(), &lower, "## 경고\n조심", 100).unwrap();
        assert_eq!(fs::read(&file).unwrap(), bytes);
    }

    #[test]
    fn a_case_alias_is_shared_only_when_it_is_not_another_live_document() {
        let t = tmp();
        let (stored, key) = (doc("Report.md"), doc("report.md"));
        open(&mut ReviewState::default(), t.path(), &stored, "## 경고\n조심");
        let file = record_file(t.path(), &key);
        let bytes = fs::read(&file).unwrap();

        // A case-sensitive volume where the stored spelling exists as its own file: two Documents, refused.
        let both_exist = |p: &Path| Ok(p.to_path_buf());
        assert_eq!(load_with(t.path(), &key, both_exist).err(), Some(FileError::WriteFailed));
        let denied = |_: &Path| Err(io::ErrorKind::PermissionDenied.into());
        assert_eq!(load_with(t.path(), &key, denied).err(), Some(FileError::WriteFailed));
        // A case-insensitive volume resolves both spellings to one file; a stored spelling that is gone is free.
        let one_file = |_: &Path| Ok(key.clone());
        assert_eq!(load_with(t.path(), &key, one_file).unwrap().rec.points.len(), 1);
        let gone = |_: &Path| Err(io::ErrorKind::NotFound.into());
        assert_eq!(load_with(t.path(), &key, gone).unwrap().rec.points.len(), 1);
        assert_eq!(fs::read(&file).unwrap(), bytes, "loading writes nothing");
    }

    #[test]
    fn an_exact_spelling_record_of_an_earlier_build_is_read_and_moved_by_the_next_save() {
        let t = tmp();
        let p = doc("Report.md");
        let mut s = ReviewState::default();
        let first = open(&mut s, t.path(), &p, "## 경고\n조심");
        let (file, old) = (record_file(t.path(), &p), legacy_file(t.path(), &p));
        assert_ne!(file, old);
        fs::rename(&file, &old).unwrap();

        assert_eq!(status_of(t.path(), &p).unwrap(), first.status);
        let again = ReviewState::default().open_at(t.path(), &p, "## 경고\n조심", 99).unwrap();
        assert_eq!(again.status, first.status);
        assert!(old.exists() && !file.exists(), "reading and an unchanged reopen move nothing");

        s = ReviewState::default();
        let id = s.open_at(t.path(), &p, "## 경고\n조심", 99).unwrap().document_id;
        s.apply_at(t.path(), id, Action::Check { id: 1 }, 5).unwrap();
        assert!(file.exists() && !old.exists());
        assert_eq!(status_of(t.path(), &p).unwrap().points[0].checked_at, Some(5));
    }

    #[test]
    fn an_earlier_builds_file_of_another_path_is_left_alone() {
        let t = tmp();
        let p = doc("Report.md");
        let old = legacy_file(t.path(), &p);
        fs::create_dir_all(old.parent().unwrap()).unwrap();
        let foreign = json!({"version": 1, "path": "elsewhere", "points": []}).to_string();
        fs::write(&old, &foreign).unwrap();
        assert_eq!(status_of(t.path(), &p).unwrap(), Status::default());
        open(&mut ReviewState::default(), t.path(), &p, "## 경고\n조심");
        assert_eq!(fs::read_to_string(&old).unwrap(), foreign);
        assert_eq!(status_of(t.path(), &p).unwrap().points.len(), 1);
    }

    // ----- the open grant -----

    // A real Folder with Documents, the shared files state, and a separate app data dir.
    struct Rig {
        _folder: tempfile::TempDir,
        data: tempfile::TempDir,
        root: PathBuf,
        files: Mutex<files::State>,
    }

    impl Rig {
        fn new(names: &[&str]) -> Self {
            let folder = tmp();
            let root = dunce::canonicalize(folder.path()).unwrap();
            for n in names {
                fs::write(root.join(n), "본문").unwrap();
            }
            let mut st = files::State::default();
            st.set_root(&root).unwrap();
            Rig { _folder: folder, data: tmp(), root, files: Mutex::new(st) }
        }
        /// Opens `name` as the shell does and returns the canonical path of the open grant.
        fn open(&self, name: &str) -> PathBuf {
            let p = self.root.join(name);
            self.files.lock().unwrap().open_document(&p.to_string_lossy()).unwrap();
            p
        }
        fn close(&self) {
            self.files.lock().unwrap().close_document();
        }
    }

    #[test]
    fn only_the_exact_open_document_attaches() {
        let r = Rig::new(&["open.md", "other.md"]);
        assert_eq!(open_grant(&r.files, &r.root.join("open.md").to_string_lossy()), Err(FileError::OutsideFolder), "nothing open yet");
        let open = r.open("open.md");
        let spelled = open.to_string_lossy().into_owned();
        assert_eq!(open_grant(&r.files, &spelled).unwrap(), open);
        // The Folder alone does not vouch for another Document, nor does another spelling of the open one.
        assert_eq!(open_grant(&r.files, &r.root.join("other.md").to_string_lossy()), Err(FileError::OutsideFolder));
        assert_eq!(open_grant(&r.files, &spelled.to_uppercase()), Err(FileError::OutsideFolder));
        r.close();
        assert_eq!(open_grant(&r.files, &spelled), Err(FileError::OutsideFolder));
    }

    #[test]
    fn review_calls_follow_the_open_grant_and_stale_ones_write_nothing() {
        let r = Rig::new(&["a.md", "b.md"]);
        let dir = r.data.path();
        let text = "## 경고\n조심";
        let a = r.open("a.md");
        let mut s = ReviewState::default();
        let id = s.open(dir, &open_grant(&r.files, &a.to_string_lossy()).unwrap(), text).unwrap().document_id;
        assert_eq!(s.current_document_id(&r.files), Some(id));

        // The open Document: both calls work and write.
        let (st, added) = s.add_agent_points(dir, &r.files, id, text, vec![agent("에이전트")]).unwrap().unwrap();
        assert_eq!(added, 1);
        let (_, added) = s.add_agent_points(dir, &r.files, id, text, vec![agent("에이전트")]).unwrap().unwrap();
        assert_eq!(added, 0);
        assert_eq!(unchecked(&st)[0], (Source::Agent, "agent", "에이전트"));
        let checked = s.apply(dir, &r.files, id, Action::Check { id: st.points[0].id }).unwrap().unwrap();
        assert!(checked.points[0].checked_at.is_some());
        let file = record_file(dir, &a);
        let before = fs::read(&file).unwrap();

        // Another Document, then none open: the attach is no longer the grant.
        let stale = || {
            assert_eq!(s.current_document_id(&r.files), None);
            assert_eq!(s.apply(dir, &r.files, id, Action::Uncheck { id: 1 }).unwrap(), None);
            assert_eq!(s.add_agent_points(dir, &r.files, id, text, vec![agent("또")]).unwrap(), None);
            assert_eq!(fs::read(&file).unwrap(), before);
        };
        r.open("b.md");
        stale();
        r.close();
        stale();
        // An older id is stale even while its Document is open.
        r.open("a.md");
        let newer = s.open(dir, &a, text).unwrap().document_id;
        assert_eq!(s.apply(dir, &r.files, id, Action::Uncheck { id: 1 }).unwrap(), None);
        assert!(s.apply(dir, &r.files, newer, Action::Uncheck { id: 1 }).unwrap().is_some());
    }

    #[test]
    fn a_storage_failure_is_an_error_and_never_reads_as_stale() {
        let r = Rig::new(&["a.md"]);
        let dir = r.data.path();
        let a = r.open("a.md");
        let mut s = ReviewState::default();
        let id = s.open(dir, &a, "## 경고\n조심").unwrap().document_id;
        let file = record_file(dir, &a);
        let foreign = json!({"version": 1, "path": "elsewhere"}).to_string();
        fs::write(&file, &foreign).unwrap();
        assert_eq!(s.apply(dir, &r.files, id, Action::Check { id: 1 }).unwrap_err(), FileError::WriteFailed);
        assert_eq!(s.add_agent_points(dir, &r.files, id, "x", vec![agent("y")]).unwrap_err(), FileError::WriteFailed);
        assert_eq!(fs::read_to_string(&file).unwrap(), foreign);
    }

    #[test]
    fn the_files_lock_is_free_while_a_record_is_written() {
        let r = Rig::new(&["a.md", "b.md"]);
        let a = r.open("a.md");
        let mut s = ReviewState::default();
        let id = s.open(r.data.path(), &a, "본문").unwrap().document_id;
        let seen = s.guarded(&r.files, id, |p| (r.files.try_lock().is_ok(), p.to_path_buf()));
        assert_eq!(seen, Some((true, a)));
        r.open("b.md");
        let mut ran = false;
        assert!(s.guarded(&r.files, id, |_| ran = true).is_none());
        assert!(!ran, "a stale call never reaches the record");
    }

    // ----- 내 코멘트 (source user) and seen -----

    fn add_user(quote: &str, comment: &str, heading: Option<&str>) -> Action {
        Action::AddUser { quote: quote.into(), comment: comment.into(), heading: heading.map(str::to_owned) }
    }

    #[test]
    fn the_new_actions_and_the_user_source_have_their_json_shapes() {
        for (j, a) in [
            (json!({"type": "addUser", "quote": "q", "comment": "c", "heading": "h"}), add_user("q", "c", Some("h"))),
            (json!({"type": "addUser", "quote": "q", "comment": "", "heading": null}), add_user("q", "", None)),
            (json!({"type": "addUser", "quote": "q", "comment": "c"}), add_user("q", "c", None)),
            (json!({"type": "remove", "id": 4}), Action::Remove { id: 4 }),
            (json!({"type": "seen", "text": "t"}), Action::Seen { text: "t".into() }),
        ] {
            assert_eq!(serde_json::from_value::<Action>(j).unwrap(), a);
        }
        assert_eq!(serde_json::to_value(Source::User).unwrap(), json!("user"));
        assert_eq!(serde_json::from_value::<Source>(json!("user")).unwrap(), Source::User);
    }

    #[test]
    fn a_user_point_is_stored_checked_trimmed_and_clamped() {
        let t = tmp();
        let p = doc("a.md");
        let mut s = ReviewState::default();
        let id = open(&mut s, t.path(), &p, "본문").document_id;
        let st = s.apply_at(t.path(), id, add_user("  고른 문장 \n", "  내 생각 ", Some(" 제목 ")), 100).unwrap().unwrap();
        let v = serde_json::to_value(&st.points[0]).unwrap();
        assert_eq!(
            v,
            json!({"id": 1, "source": "user", "kind": "user", "heading": "제목", "quote": "고른 문장", "note": null,
                "checkedAt": 100, "checkedBy": "user", "comment": "내 생각", "replies": [], "resolved": false})
        );
        // An empty comment and an empty heading are stored as null.
        let st = s.apply_at(t.path(), id, add_user("둘째", " \n", Some("  ")), 200).unwrap().unwrap();
        assert_eq!((st.points[1].id, st.points[1].comment.clone(), st.points[1].heading.clone(), st.points[1].checked_at), (2, None, None, Some(200)));
        // Clamped by characters, not bytes.
        let st = s.apply_at(t.path(), id, add_user(&"가".repeat(600), &"나".repeat(2500), None), 300).unwrap().unwrap();
        assert_eq!(st.points[2].quote.chars().count(), 500);
        assert_eq!(st.points[2].comment.as_ref().unwrap().chars().count(), 2000);
        // White space the cut leaves at the end goes too.
        let st = s.apply_at(t.path(), id, add_user(&format!("{} 끝", "a".repeat(499)), "", None), 400).unwrap().unwrap();
        assert_eq!(st.points[3].quote, "a".repeat(499));
        // It is on disk: a new session reads the same.
        assert_eq!(status_of(t.path(), &p).unwrap(), st);
    }

    #[test]
    fn an_empty_quote_and_a_51st_user_point_are_refused_and_write_nothing() {
        let t = tmp();
        let p = doc("a.md");
        let mut s = ReviewState::default();
        let id = open(&mut s, t.path(), &p, "본문").document_id;
        assert_eq!(s.apply_at(t.path(), id, add_user(" \n\t", "말", None), 10), Err(FileError::WriteFailed));
        assert!(!record_file(t.path(), &p).exists(), "a refused action writes no record");
        for n in 0..USER_CAP {
            s.apply_at(t.path(), id, add_user(&format!("문장 {n}"), "", None), 10).unwrap().unwrap();
        }
        let bytes = fs::read(record_file(t.path(), &p)).unwrap();
        assert_eq!(s.apply_at(t.path(), id, add_user("하나 더", "", None), 20), Err(FileError::WriteFailed));
        assert_eq!(fs::read(record_file(t.path(), &p)).unwrap(), bytes);
        assert_eq!(status_of(t.path(), &p).unwrap().points.len(), USER_CAP);
        // Removing one makes room again.
        s.apply_at(t.path(), id, Action::Remove { id: 1 }, 30).unwrap().unwrap();
        let st = s.apply_at(t.path(), id, add_user("하나 더", "", None), 40).unwrap().unwrap();
        assert_eq!(st.points.len(), USER_CAP);
        assert_eq!(st.points.last().unwrap().id, USER_CAP as u32 + 1, "ids are never reused");
    }

    #[test]
    fn remove_deletes_only_user_points() {
        let t = tmp();
        let p = doc("a.md");
        let mut s = ReviewState::default();
        let id = open(&mut s, t.path(), &p, "## 경고\n조심").document_id;
        s.add_agent_points_at(t.path(), id, "## 경고\n조심", vec![agent("조심")], 5).unwrap().unwrap();
        let st = s.apply_at(t.path(), id, add_user("조심", "봄", None), 10).unwrap().unwrap();
        let mine = st.points.iter().find(|p| p.source == Source::User).unwrap().id;
        let others: Vec<u32> = st.points.iter().filter(|p| p.source != Source::User).map(|p| p.id).collect();
        assert!(!others.is_empty());
        for other in others {
            assert_eq!(s.apply_at(t.path(), id, Action::Remove { id: other }, 20), Err(FileError::WriteFailed));
        }
        assert_eq!(status_of(t.path(), &p).unwrap(), st, "nothing removed");
        // An unknown id changes nothing, like the other actions.
        assert_eq!(s.apply_at(t.path(), id, Action::Remove { id: 999 }, 20).unwrap().unwrap(), st);
        let after = s.apply_at(t.path(), id, Action::Remove { id: mine }, 30).unwrap().unwrap();
        assert_eq!(after.points.len(), st.points.len() - 1);
        assert!(after.points.iter().all(|p| p.source != Source::User));
    }

    #[test]
    fn replies_read_back_in_order_skip_foreign_files_and_go_with_their_comment() {
        let t = tmp();
        let p = doc("a.md");
        let mut s = ReviewState::default();
        let id = open(&mut s, t.path(), &p, "본문").document_id;
        s.apply_at(t.path(), id, add_user("하나", "말", None), 10).unwrap().unwrap();
        let st = s.apply_at(t.path(), id, add_user("둘", "말", None), 20).unwrap().unwrap();
        let record = fs::read(record_file(t.path(), &p)).unwrap();
        let reply = |body: Option<&str>, resolved, created_at| Reply {
            author: if body.is_some() { Author::Agent } else { Author::User },
            agent: None, body: body.map(str::to_string), resolved, comment: Some("말".into()), created_at,
        };
        let (one, two) = (&st.points[0], &st.points[1]);
        // 1000 sorts before 999 by name, after it by time; b sorts after a within one time.
        save_reply(t.path(), &p, one, reply(None, Some(false), 1000), "b").unwrap();
        save_reply(t.path(), &p, one, reply(Some("둘째"), Some(true), 1000), "a").unwrap();
        save_reply(t.path(), &p, one, reply(Some("첫째"), None, 999), "c").unwrap();
        save_reply(t.path(), &p, two, reply(Some("다른 점"), Some(true), 5), "d").unwrap();
        // The same id with another creation time is an older point's.
        save_reply(t.path(), &p, &Point { created_at: 9, ..one.clone() }, reply(Some("옛 점"), None, 2000), "e").unwrap();

        let dir = replies_dir(t.path(), &p);
        let good: Value = serde_json::from_slice(&fs::read(dir.join("999-c.json")).unwrap()).unwrap();
        assert_eq!(good, json!({"version": 1, "path": p.to_string_lossy(), "point": 1, "point_created_at": 10,
            "author": "agent", "agent": null, "body": "첫째", "resolved": null, "comment": "말", "created_at": 999}));
        let with = |key: &str, value: Value| {
            let mut v = good.clone();
            v[key] = value;
            v.to_string()
        };
        fs::write(dir.join("3000-x.json"), "{ not json").unwrap();
        fs::write(dir.join("3001-x.json"), with("version", json!(2))).unwrap();
        fs::write(dir.join("3002-x.json"), with("path", json!(doc("b.md").to_string_lossy()))).unwrap();
        fs::write(dir.join(".km-x.tmp"), good.to_string()).unwrap();

        let read = read_canonical_status(t.path(), &p).unwrap();
        assert_eq!(read.points[0].replies,
            [reply(Some("첫째"), None, 999), reply(Some("둘째"), Some(true), 1000), reply(None, Some(false), 1000)]);
        assert!(!read.points[0].resolved, "the person reopened it");
        assert!(read.points[1].resolved);
        s.apply_at(t.path(), id, Action::Comment { id: 2, comment: "아직 아니다".into() }, 25).unwrap().unwrap();
        assert!(!read_canonical_status(t.path(), &p).unwrap().points[1].resolved, "a changed comment is open again");
        s.apply_at(t.path(), id, Action::Comment { id: 2, comment: "말".into() }, 26).unwrap().unwrap();
        assert_eq!(fs::read(record_file(t.path(), &p)).unwrap(), record, "the record is never written");

        s.apply_at(t.path(), id, Action::Remove { id: 1 }, 30).unwrap().unwrap();
        let mut left: Vec<_> = fs::read_dir(&dir).unwrap().flatten().map(|e| e.file_name().into_string().unwrap()).collect();
        left.sort();
        assert_eq!(left, [".km-x.tmp", "2000-e.json", "3000-x.json", "3001-x.json", "3002-x.json", "5-d.json"]);
        assert_eq!(read_canonical_status(t.path(), &p).unwrap().points[0].replies.len(), 1);
    }

    #[test]
    fn the_person_resolves_and_reopens_with_entries_and_the_record_stays() {
        let t = tmp();
        let p = doc("a.md");
        let mut s = ReviewState::default();
        let id = open(&mut s, t.path(), &p, "## 경고\n조심").document_id;
        let st = s.apply_at(t.path(), id, add_user("하나", "말", None), 10).unwrap().unwrap();
        let mine = st.points.last().unwrap().clone();
        let record = fs::read(record_file(t.path(), &p)).unwrap();
        let agent = Reply { author: Author::Agent, agent: Some("a".into()), body: Some("고침".into()), resolved: None, comment: mine.comment.clone(), created_at: 500 };
        save_reply(t.path(), &p, &mine, agent, "x").unwrap();
        let names = || {
            let mut names: Vec<_> = fs::read_dir(replies_dir(t.path(), &p)).unwrap().flatten().map(|e| e.file_name().into_string().unwrap()).collect();
            names.sort();
            names
        };
        let resolve = |id: u32, resolved, at| {
            let action = serde_json::from_value(json!({"type": "resolve", "id": id, "resolved": resolved})).unwrap();
            let st = s.apply_at(t.path(), 1, action, at).unwrap().unwrap();
            st.points.into_iter().find(|p| p.id == mine.id).unwrap()
        };
        assert_eq!(id, 1);

        // Not a comment, unknown, or already open: nothing is written.
        for (id, resolved) in [(st.points[0].id, true), (99, true), (mine.id, false)] {
            assert!(!resolve(id, resolved, 20).resolved);
        }
        assert_eq!(names(), ["500-x.json"]);

        // The clock is behind the newest entry, so the new one goes right after it.
        assert!(resolve(mine.id, true, 20).resolved);
        assert!(resolve(mine.id, true, 30).resolved, "a repeat writes nothing");
        let suffix = format!("user-{}.json", mine.id);
        assert_eq!(names(), ["500-x.json".to_string(), format!("501-{suffix}")]);
        let point = resolve(mine.id, false, 600);
        assert_eq!(names(), ["500-x.json".to_string(), format!("501-{suffix}"), format!("600-{suffix}")]);
        assert_eq!(fs::read(record_file(t.path(), &p)).unwrap(), record, "the record is never written");

        // What the card gets.
        let v = serde_json::to_value(&point).unwrap();
        assert_eq!(v["resolved"], json!(false));
        let shown: Vec<_> = v["replies"].as_array().unwrap().iter().map(|r| (r["author"].clone(), r["agent"].clone(), r["body"].clone())).collect();
        let user = (json!("user"), Value::Null, Value::Null);
        assert_eq!(shown, [(json!("agent"), json!("a"), json!("고침")), user.clone(), user]);

        // A comment changed after it was resolved is open again, also after a reopen of the Document.
        assert!(resolve(mine.id, true, 700).resolved);
        let st = s.apply_at(t.path(), id, Action::Comment { id: mine.id, comment: "다른 말".into() }, 800).unwrap().unwrap();
        assert!(!st.points.iter().find(|p| p.id == mine.id).unwrap().resolved);
        assert!(resolve(mine.id, true, 900).resolved);
        let again = open(&mut ReviewState::default(), t.path(), &p, "## 경고\n조심").status;
        let point = again.points.iter().find(|p| p.id == mine.id).unwrap();
        assert_eq!((point.resolved, point.replies.len()), (true, 5));
    }

    #[test]
    fn refresh_returns_a_status_once_after_an_agent_reply_and_nothing_for_a_stale_attach() {
        let r = Rig::new(&["a.md", "b.md"]);
        let dir = r.data.path();
        let a = r.open("a.md");
        let mut s = ReviewState::default();
        let id = s.open(dir, &a, "본문").unwrap().document_id;
        assert_eq!(s.refresh(dir, &r.files, id).unwrap(), None, "no folder yet");
        let st = s.apply(dir, &r.files, id, add_user("하나", "말", None)).unwrap().unwrap();
        let point = st.points[0].clone();
        let reply = |body: &str| {
            let reply = Reply { author: Author::Agent, agent: None, body: Some(body.into()), resolved: Some(true), comment: Some("말".into()), created_at: 5 };
            save_reply(dir, &a, &point, reply, body).unwrap();
        };
        reply("one");
        assert_eq!(s.refresh(dir, &r.files, id + 1).unwrap(), None, "a stale id");
        let st = s.refresh(dir, &r.files, id).unwrap().unwrap();
        assert_eq!((st.points[0].replies.len(), st.points[0].resolved), (1, true));
        assert_eq!(s.refresh(dir, &r.files, id).unwrap(), None);

        // The shell drops the status of `seen`, so a reply that arrived before it is still news.
        reply("two");
        s.apply(dir, &r.files, id, Action::Seen { text: "본문".into() }).unwrap().unwrap();
        assert_eq!(s.refresh(dir, &r.files, id).unwrap().unwrap().points[0].replies.len(), 2);
        // The person's own action already returned what it wrote.
        s.apply(dir, &r.files, id, Action::Resolve { id: point.id, resolved: false }).unwrap().unwrap();
        assert_eq!(s.refresh(dir, &r.files, id).unwrap(), None);

        // Another Document is open: the old attach learns nothing.
        reply("three");
        r.open("b.md");
        assert_eq!(s.refresh(dir, &r.files, id).unwrap(), None);
    }

    /// A marker of another process, `age` seconds old (negative: dated ahead).
    fn put_marker(dir: &Path, p: &Path, name: &str, age: i64) -> PathBuf {
        let file = waits_dir(dir, p).join(name);
        fs::create_dir_all(file.parent().unwrap()).unwrap();
        fs::write(&file, b"1").unwrap();
        let (now, by) = (SystemTime::now(), Duration::from_secs(age.unsigned_abs()));
        let modified = if age < 0 { now + by } else { now - by };
        fs::OpenOptions::new().write(true).open(&file).unwrap().set_modified(modified).unwrap();
        file
    }

    #[test]
    fn a_wait_marker_is_live_for_a_while_and_only_so_far_ahead() {
        let t = tmp();
        let p = doc("a.md");
        assert!(!is_waiting(t.path(), &p), "no folder");
        for (age, live) in [(1, true), (10, false), (-25, true), (-55, true), (-90, false)] {
            let file = put_marker(t.path(), &p, "other", age);
            assert_eq!(is_waiting(t.path(), &p), live, "{age}");
            assert!(!is_waiting(t.path(), &doc("b.md")));
            fs::remove_file(file).unwrap();
        }
    }

    #[test]
    fn a_wait_marker_renews_ends_or_is_held_and_its_start_removes_old_ones() {
        let t = tmp();
        let p = doc("a.md");
        let (old, recent) = (put_marker(t.path(), &p, "old", 70), put_marker(t.path(), &p, "recent", 30));
        let marker = WaitMarker::start(t.path(), &p);
        assert!(!old.exists() && recent.exists());
        let file = marker.file.clone();
        assert!(is_waiting(t.path(), &p));
        let name = file.file_name().unwrap().to_str().unwrap();
        put_marker(t.path(), &p, name, 10);
        assert!(!is_waiting(t.path(), &p));
        marker.touch();
        assert!(is_waiting(t.path(), &p), "a poll renews it");
        drop(marker);
        assert!(!file.exists());

        WaitMarker::start(t.path(), &p).hold();
        let ahead = fs::metadata(&file).unwrap().modified().unwrap().duration_since(SystemTime::now()).unwrap();
        assert!(ahead > Duration::from_secs(20) && ahead <= WAIT_HELD, "{ahead:?}");
        // The next wait of the process takes the held file over and deletes it when it ends.
        drop(WaitMarker::start(t.path(), &p));
        assert!(!file.exists());

        // A folder that cannot be made is ignored.
        let blocked = t.path().join("file");
        fs::write(&blocked, "x").unwrap();
        WaitMarker::start(&blocked, &p).hold();
    }

    #[test]
    fn refresh_returns_a_status_once_when_a_wait_begins_and_once_when_it_ends() {
        let r = Rig::new(&["a.md"]);
        let dir = r.data.path();
        let a = r.open("a.md");
        let mut s = ReviewState::default();
        let running = WaitMarker::start(dir, &a);
        let opened = s.open(dir, &a, "본문").unwrap();
        let id = opened.document_id;
        assert!(opened.status.waiting);
        assert_eq!(s.refresh(dir, &r.files, id).unwrap(), None, "already running at the open: no transition");
        drop(running);
        assert!(!s.refresh(dir, &r.files, id).unwrap().unwrap().waiting);
        assert_eq!(s.refresh(dir, &r.files, id).unwrap(), None);

        let marker = WaitMarker::start(dir, &a);
        // The shell drops the status of `seen`, and a reattach after an outside write is not a first open.
        s.apply(dir, &r.files, id, Action::Seen { text: "본문".into() }).unwrap().unwrap();
        let id = s.open(dir, &a, "본문").unwrap().document_id;
        assert!(s.refresh(dir, &r.files, id).unwrap().unwrap().waiting);
        assert_eq!(s.refresh(dir, &r.files, id).unwrap(), None);
        marker.hold();
        assert_eq!(s.refresh(dir, &r.files, id).unwrap(), None, "a timeout keeps the label");
        drop(WaitMarker::start(dir, &a));
        assert!(!s.refresh(dir, &r.files, id).unwrap().unwrap().waiting);
        assert_eq!(s.refresh(dir, &r.files, id).unwrap(), None);
    }

    #[test]
    fn user_points_survive_regeneration_and_do_not_count_toward_the_cap() {
        let t = tmp();
        let p = doc("a.md");
        let mut s = ReviewState::default();
        let text = "## 경고\n조심";
        let id = open(&mut s, t.path(), &p, text).document_id;
        for n in 0..30 {
            s.apply_at(t.path(), id, add_user(&format!("내 문장 {n}"), "", None), 10).unwrap().unwrap();
        }
        // One of them unchecked: still the person's, still kept.
        let st = s.apply_at(t.path(), id, Action::Uncheck { id: 2 }, 11).unwrap().unwrap();
        let unchecked_user = st.points.iter().find(|p| p.id == 2).unwrap();
        assert_eq!((unchecked_user.source, unchecked_user.checked_at, unchecked_user.comment.clone()), (Source::User, None, None));

        // A full set of agent points still fits beside 30 user points.
        let agents: Vec<AgentPoint> = (0..25).map(|n| agent(&format!("에이전트 문장 {n}"))).collect();
        let st = s.add_agent_points_at(t.path(), id, text, agents, 20).unwrap().unwrap();
        assert_eq!(st.points.iter().filter(|p| p.source == Source::Agent).count(), CAP);
        assert_eq!(st.points.iter().filter(|p| p.source == Source::User).count(), 30);

        // Rule regeneration on a changed text (reopen, a new session) keeps every user point as it was.
        let users = |st: &Status| -> Vec<Point> { st.points.iter().filter(|p| p.source == Source::User).cloned().collect() };
        let before = users(&st);
        let reopened = ReviewState::default().open_at(t.path(), &p, "## 결정\n아주 다른 내용\n\n- [ ] 할 일", 50).unwrap();
        assert_eq!(users(&reopened.status), before);

        // 검토 완료 leaves a checked user point's comment and time alone and bulk-checks the unchecked one.
        let id = s.open_at(t.path(), &p, text, 60).unwrap().document_id;
        s.apply_at(t.path(), id, Action::Comment { id: 3, comment: "남긴 말".into() }, 70).unwrap().unwrap();
        let done = s.apply_at(t.path(), id, Action::Complete { text: text.into() }, 80).unwrap().unwrap();
        let by_id = |n: u32| done.points.iter().find(|p| p.id == n).unwrap().clone();
        assert_eq!((by_id(3).checked_at, by_id(3).checked_by, by_id(3).comment), (Some(10), Some(CheckedBy::User), Some("남긴 말".into())));
        assert_eq!((by_id(2).checked_at, by_id(2).checked_by), (Some(80), Some(CheckedBy::Completion)));
        // And a later reopen of a changed text still has all 30.
        let later = ReviewState::default().open_at(t.path(), &p, "완전히 새 문단입니다.", 90).unwrap();
        assert_eq!(users(&later.status).len(), 30);
    }

    #[test]
    fn seen_is_stored_raw_returned_on_open_and_absent_until_then() {
        let t = tmp();
        let p = doc("a.md");
        let text = "## 경고\n조심";
        let mut s = ReviewState::default();
        let opened = open(&mut s, t.path(), &p, text);
        assert_eq!(opened.seen, None);
        assert_eq!(serde_json::to_value(&opened).unwrap()["seen"], Value::Null);
        let file = record_file(t.path(), &p);
        let old: Value = serde_json::from_slice(&fs::read(&file).unwrap()).unwrap();
        assert!(old.get("seen").is_none(), "a record that never stored one has no key");

        let raw = "\u{feff}본 글\r\n끝\r\n";
        let st = s.apply_at(t.path(), opened.document_id, Action::Seen { text: raw.into() }, 10).unwrap().unwrap();
        assert_eq!(st, opened.status, "seen changes no point");
        assert!(serde_json::to_value(&st).unwrap().get("seen").is_none(), "the status never carries it");
        let v: Value = serde_json::from_slice(&fs::read(&file).unwrap()).unwrap();
        assert_eq!(v["seen"], json!(raw));

        // The same text again writes nothing.
        let bytes = fs::read(&file).unwrap();
        s.apply_at(t.path(), opened.document_id, Action::Seen { text: raw.into() }, 20).unwrap().unwrap();
        assert_eq!(fs::read(&file).unwrap(), bytes);

        // A new session gets it back, also for a text that changed since; opening does not move it.
        let again = ReviewState::default().open_at(t.path(), &p, "## 경고\n달라짐", 30).unwrap();
        assert_eq!(again.seen.as_deref(), Some(raw));
        assert_eq!(ReviewState::default().open_at(t.path(), &p, "## 경고\n달라짐", 31).unwrap().seen.as_deref(), Some(raw));
        assert_eq!(serde_json::to_value(&again).unwrap()["seen"], json!(raw));
    }

    #[test]
    fn seen_alone_creates_the_record_of_a_document_with_nothing_to_review() {
        let t = tmp();
        let p = doc("a.md");
        let mut s = ReviewState::default();
        let opened = open(&mut s, t.path(), &p, "그냥 글");
        assert!(!record_file(t.path(), &p).exists());
        s.apply_at(t.path(), opened.document_id, Action::Seen { text: "그냥 글".into() }, 10).unwrap().unwrap();
        let reopened = ReviewState::default().open_at(t.path(), &p, "그냥 글", 20).unwrap();
        assert_eq!((reopened.seen.as_deref(), reopened.status.points.len()), (Some("그냥 글"), 0));
    }

    #[test]
    fn completion_also_stores_seen() {
        let t = tmp();
        let p = doc("a.md");
        let mut s = ReviewState::default();
        let id = open(&mut s, t.path(), &p, "## 경고\n조심").document_id;
        s.apply_at(t.path(), id, Action::Seen { text: "옛 글".into() }, 5).unwrap().unwrap();
        s.apply_at(t.path(), id, Action::Complete { text: "## 경고\r\n조심".into() }, 10).unwrap().unwrap();
        let v: Value = serde_json::from_slice(&fs::read(record_file(t.path(), &p)).unwrap()).unwrap();
        assert_eq!((v["seen"].clone(), v["completion"]["snapshot"].clone()), (json!("## 경고\r\n조심"), json!("## 경고\r\n조심")));
        assert_eq!(ReviewState::default().open_at(t.path(), &p, "## 경고\n조심", 20).unwrap().seen.as_deref(), Some("## 경고\r\n조심"));
    }

    #[test]
    fn a_version_1_file_of_an_earlier_build_stays_byte_identical_and_lossless_on_reopen() {
        let t = tmp();
        let p = doc("a.md");
        let text = "## 경고\n조심";
        let file = record_file(t.path(), &p);
        fs::create_dir_all(file.parent().unwrap()).unwrap();
        // What the build before `seen` and source `user` wrote for this text.
        let old = serde_json::to_vec_pretty(&json!({
            "version": 1, "path": p.to_string_lossy(), "nextId": 2,
            "points": [{"id": 1, "source": "rule", "kind": "warning", "heading": "경고", "quote": "조심", "note": null,
                "createdAt": 1, "checkedAt": null, "checkedBy": null, "comment": null}],
            "completion": null
        }))
        .unwrap();
        fs::write(&file, &old).unwrap();
        let opened = ReviewState::default().open_at(t.path(), &p, text, 99).unwrap();
        assert_eq!((opened.seen, opened.status.points.len()), (None, 1));
        assert_eq!(fs::read(&file).unwrap(), old);
        assert!(!fs::read_dir(t.path().join("reviews")).unwrap().flatten().any(|e| e.file_name().to_string_lossy().contains("bak")));
    }

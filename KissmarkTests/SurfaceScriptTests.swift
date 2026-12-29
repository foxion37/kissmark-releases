import Foundation
import Testing
@testable import Kissmark

/// The exact JavaScript the Document surface evaluates, byte for byte.
@MainActor
struct SurfaceScriptTests {
    @Test func setMarkdownDecodesItsBase64Text() {
        #expect(DocumentSurfaceView.setMarkdownScript("# 새 본문") == """
        (function(){
          var raw = atob('IyDsg4gg67O466y4');
          var bytes = Uint8Array.from(raw, function(c){ return c.charCodeAt(0); });
          var text = new TextDecoder('utf-8').decode(bytes);
          if (window.KissmarkEditor) { window.KissmarkEditor.setMarkdown(text); }
        })();
        """)
    }

    @Test func setChangesDecodesTheBaselineAndSendsBothFlags() {
        let script = { (enabled: Bool, notice: Bool) in
            DocumentSurfaceView.setChangesScript(DocumentChanges(enabled: enabled, baseline: "기준", notice: notice))
        }
        #expect(script(true, false) == """
        (function(){
          var raw = atob('6riw7KSA');
          var bytes = Uint8Array.from(raw, function(c){ return c.charCodeAt(0); });
          var baseline = new TextDecoder('utf-8').decode(bytes);
          if (window.KissmarkEditor) { window.KissmarkEditor.setChanges({ enabled: true, baseline: baseline, notice: false }); }
        })();
        """)
        #expect(script(false, true).contains("{ enabled: false, baseline: baseline, notice: true }"))
    }

    @Test func bootstrapScriptIsUnchanged() {
        let script = DocumentSurfaceView.bootstrapScript(
            text: "# 제목", mode: .edit, viewMode: .source, style: [:], ui: "{}"
        )
        #expect(script == """
        (function(){
          window.__KISSMARK_INITIAL_MODE__ = 'edit';
          window.__KISSMARK_INITIAL_VIEW__ = 'source';
          window.__KISSMARK_UI__ = {};
          if (document.documentElement) {  }
          try {
            var raw = atob('IyDsoJzrqqk=');
            var bytes = Uint8Array.from(raw, function(c){ return c.charCodeAt(0); });
            window.__KISSMARK_INITIAL_MARKDOWN__ = new TextDecoder('utf-8').decode(bytes);
          } catch (e) {
            window.__KISSMARK_INITIAL_MARKDOWN__ = '';
          }
        })();
        """)
    }

    @Test func editorCallPassesTheValueAsJSON() {
        #expect(
            DocumentSurfaceView.editorCallScript("find", ["id": 1])
                == #"window.KissmarkEditor && window.KissmarkEditor.find({"id":1});"#
        )
    }
}

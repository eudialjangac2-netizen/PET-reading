/* =====================================================================
   PET READING - SHARED ENGINE
   =====================================================================
   Dùng chung cho toàn bộ 6 Part (Part 1-6). Mỗi trang bai-tap-doc.html
   chỉ cần include file này + gọi PETEngine.init(config) sau khi đã
   render xong UI riêng của partType.

   CÁCH DÙNG (renderer của từng partType phải cung cấp):
   ---------------------------------------------------------------------
   PETEngine.init({
     // --- Thông tin bài ---
     exerciseName: "Test 1 - Part 1",
     webhookUrl: "https://script.google.com/macros/s/.../exec",

     // --- Mã đăng nhập ---
     studentCode: "72PETRB",

     // --- Cấu hình theme (tuỳ chọn) ---
     theme: {
       primary: "#d4a017", primaryLight: "#fbe380", accent: "#fbc02d",
       bgMain: "#fcf9e8", borderColor: "#f3e6a1",
       avatarImg: "data:image/png;base64,....",  // ảnh mascot gốc
       titleEmoji: "🍋"
     },

     // --- Highlight ---
     highlightScope: "full" | "left",   // "left" = chỉ #leftPane được highlight

     // --- Anti-spam ---
     spamThresholdSeconds: 1.5,          // Part 6 dùng 0.6 (gõ chữ nhanh hơn chọn)

     // --- Danh sách câu hỏi (bắt buộc) ---
     questionIds: [1,2,3,4,5],

     // --- Hàm đọc/ghi đáp án hiện tại trên DOM (renderer tự viết theo UI) ---
     getSelectedAnswer(qId) { ... return string | "" },
     setAnswerValue(qId, value) { ... },   // dùng cho auto-fill

     // --- Đáp án đúng ---
     getCorrectAnswer(qId) { ... return string },      // giá trị chuẩn (vd "A")
     getAlternateAnswer(qId) { ... return string },    // 1 giá trị SAI hợp lệ, dùng cho Auto-Fill Sai

     // --- Chấm điểm tuỳ biến (tuỳ chọn) ---
     // Mặc định: so khớp val === getCorrectAnswer(qId)
     // Part 6 cần override vì đáp án là mảng nhiều biến thể + không phân biệt hoa/thường
     isCorrectMatch(qId, userVal) { ... return boolean },

     // --- Chặn trùng đáp án (chỉ Part 2 cần true) ---
     checkDuplicates: false,

     // --- Xoá toàn bộ đáp án (dùng khi bị khoá do spam lần 4+) ---
     clearAllAnswers() { ... }
   });

   Các hàm gọi từ HTML (onclick="..."):
     PETEngine.startExercise()
     PETEngine.onAnswerChange(qId)         // gọi trong onchange/oninput của mỗi input
     PETEngine.checkAnswers()
     PETEngine.closeModal()
     PETEngine.applyHighlight(color)
     PETEngine.teacherAutoFill(isCorrect)
     PETEngine.toggleAntiCheat()
     PETEngine.changeWebhookUrl()          // đổi URL runtime (tuỳ chọn dùng)
   ===================================================================== */

(function (window, document) {
  "use strict";

  const PETEngine = {};

  // ---------------------------------------------------------------------
  // Internal state
  // ---------------------------------------------------------------------
  let cfg = null;
  let studentName = "";
  let studentCodeUsed = "";
  let loginInProgress = false;
  let isTeacher = false;
  let startTime = null;
  let attemptCount = 0;
  let tabSwitchCount = 0;
  let spamViolations = 0;
  let lastChangedQuestion = null;
  let lastChangeTimestamp = 0;
  let firstSubmissionDataSent = false;
  let antiCheatBypassed = false;
  let currentSelectionRange = null;
  let isLocked = false;      // true từ lúc nộp bài cho tới khi bấm Làm lại
  let lastResult = null;     // {correct,total,results:{qId:bool},dateText,durationText}

  // ---------------------------------------------------------------------
  // INIT
  // ---------------------------------------------------------------------
  PETEngine.init = function (config) {
    cfg = Object.assign(
      {
        studentCode: "72PETRB",
        highlightScope: "full",
        spamThresholdSeconds: 1.5,
        checkDuplicates: false,
        questionIds: [],
      },
      config
    );

    if (cfg.theme) applyTheme(cfg.theme);
    wireAntiCopy();
    wireTabSwitchCounter();
    wireHighlightListener();

    // Trạng thái nút nộp bài ban đầu
    validateAnswersState();
  };

  // ---------------------------------------------------------------------
  // XÁC THỰC HỌC SINH — tra trực tiếp trên Google Sheet (tab "Mã HS - Mã lớp")
  // qua Apps Script, KHÔNG còn tải danh sách học sinh về trình duyệt / GitHub.
  // Trả về: { ok:true, name } | { ok:false, reason:"not_found"|"wrong_class" } | throw nếu lỗi mạng
  // ---------------------------------------------------------------------
  async function verifyStudentLogin(code, classCode) {
    const url = `${cfg.webhookUrl}?action=login&studentCode=${encodeURIComponent(code)}&classCode=${encodeURIComponent(classCode)}`;
    const res = await fetch(url);
    if (!res.ok) throw new Error("HTTP " + res.status);
    return await res.json();
  }
  // ---------------------------------------------------------------------
  // THEME
  // ---------------------------------------------------------------------
  function applyTheme(theme) {
    const root = document.documentElement.style;
    if (theme.primary) root.setProperty("--primary", theme.primary);
    if (theme.primaryLight) root.setProperty("--primary-light", theme.primaryLight);
    if (theme.accent) root.setProperty("--accent", theme.accent);
    if (theme.bgMain) root.setProperty("--bg-main", theme.bgMain);
    if (theme.borderColor) root.setProperty("--border-color", theme.borderColor);

    const avatarEl = document.getElementById("loginAvatarImg");
    if (avatarEl && theme.avatarImg) avatarEl.src = theme.avatarImg;

    const titleEl = document.getElementById("appTitle");
    if (titleEl && theme.titleEmoji && cfg.exerciseName) {
      titleEl.textContent = theme.titleEmoji + " " + cfg.exerciseName;
    }
  }

  // ---------------------------------------------------------------------
  // ANTI-COPY (giống nhau tuyệt đối ở mọi Part)
  // ---------------------------------------------------------------------
  function wireAntiCopy() {
    document.addEventListener("copy", function (e) {
      if (antiCheatBypassed) return;
      e.preventDefault();
      if (e.clipboardData) e.clipboardData.setData("text/plain", "");
      alert("⚠️ Hệ thống đã khóa chức năng Sao Chép (Copy)!");
    });
    document.addEventListener("cut", function (e) { if (!antiCheatBypassed) e.preventDefault(); });
    document.addEventListener("contextmenu", function (e) { if (!antiCheatBypassed) e.preventDefault(); });
    document.addEventListener("dragstart", function (e) { if (!antiCheatBypassed) e.preventDefault(); });
    document.addEventListener("keydown", function (e) {
      if (antiCheatBypassed) return;
      if ((e.ctrlKey || e.metaKey) && ["c", "C", "x", "X", "p", "P"].includes(e.key)) {
        e.preventDefault();
        alert("⚠️ Thao tác sao chép / in ấn bị cấm!");
      }
    });
  }

  // ---------------------------------------------------------------------
  // TAB-SWITCH COUNTER
  // ---------------------------------------------------------------------
  function wireTabSwitchCounter() {
    document.addEventListener("visibilitychange", function () {
      if (document.hidden && !antiCheatBypassed) {
        tabSwitchCount++;
        updateTabBadge();
      }
    });
  }

  function updateTabBadge() {
    const badge = document.getElementById("tabBadge");
    if (badge) badge.textContent = `Chuyển tab: ${tabSwitchCount} lần`;
  }


  // LOGIN
  // ---------------------------------------------------------------------
  PETEngine.startExercise = async function () {
    const codeFieldRaw = (document.getElementById("studentName").value || "").trim();
    const accessCodeInput = (document.getElementById("accessCode").value || "").trim();
    const errEl = document.getElementById("studentCodeErr");
    if (errEl) errEl.textContent = "";

    if (!codeFieldRaw) { alert("Vui lòng nhập Mã học sinh!"); return; }

    // --- Học sinh: kiểm tra (mã học sinh + mã lớp) trực tiếp trên Google Sheet ---
    if (loginInProgress) return;
    loginInProgress = true;
    const startBtn = document.querySelector("#loginScreen .btn-start");
    const startBtnText = startBtn ? startBtn.textContent : "";
    if (startBtn) { startBtn.disabled = true; startBtn.textContent = "Đang kiểm tra..."; }

    let result;
    try {
      result = await verifyStudentLogin(codeFieldRaw, accessCodeInput);
    } catch (err) {
      console.warn("Lỗi kiểm tra đăng nhập:", err);
      result = { ok: false, reason: "network" };
    } finally {
      loginInProgress = false;
      if (startBtn) { startBtn.disabled = false; startBtn.textContent = startBtnText; }
    }

    if (!result || !result.ok) {
      const reason = result && result.reason;
      const msg = reason === "not_found"
        ? "Mã học sinh không có trong danh sách lớp. Kiểm tra lại hoặc hỏi giáo viên."
        : reason === "wrong_class"
          ? "Mã lớp không đúng với mã học sinh này. Kiểm tra lại hoặc hỏi giáo viên."
          : "Không kết nối được để kiểm tra đăng nhập. Kiểm tra mạng rồi thử lại.";
      if (reason === "not_found" && errEl) errEl.textContent = msg; else alert(msg);
      return;
    }

    const normalizedCode = codeFieldRaw.toUpperCase();
    if (result.teacher) {
      // Mã giáo viên (tab "Mã GV" trên Google Sheet): bypass anti-cheat, có thanh công cụ QA
      isTeacher = true;
      antiCheatBypassed = true;
      studentName = result.name || "Giáo viên (QA)";
      studentCodeUsed = normalizedCode;
      const toolbar = document.getElementById("teacherToolbar");
      if (toolbar) toolbar.style.display = "flex";
      finishLogin();
      return;
    }
    isTeacher = false;
    studentName = result.name;
    studentCodeUsed = normalizedCode;
    finishLogin();
  };

  function finishLogin() {
    startTime = new Date();
    buildWatermark();
    document.getElementById("loginScreen").style.display = "none";
    document.getElementById("mainApp").style.display = "flex";
    checkPendingRedo();
  };

  // ---------------------------------------------------------------------
  // WATERMARK (chống chụp lén đề bài — hiển thị mờ, không cản trở đọc bài)
  // ---------------------------------------------------------------------
  function buildWatermark() {
    const wm = document.getElementById("watermark");
    if (!wm) return;
    const label = (studentName || cfg.exerciseName || "PET Reading") + " • " + new Date().toLocaleDateString("vi-VN");
    const html = [];
    for (let i = 0; i < 40; i++) {
      html.push(`<span>${label}</span>`);
    }
    wm.innerHTML = html.join("");
  }

  // ---------------------------------------------------------------------
  // HIGHLIGHT
  // ---------------------------------------------------------------------
  function wireHighlightListener() {
    document.addEventListener("selectionchange", function () {
      const selection = window.getSelection();
      const hlPopup = document.getElementById("hlPopup");
      if (!hlPopup) return;

      const scopeEl = cfg.highlightScope === "left" ? document.getElementById("leftPane") : document;

      if (selection && !selection.isCollapsed && selection.toString().trim().length > 0) {
        const anchorNode = selection.anchorNode;
        const inScope = cfg.highlightScope === "left"
          ? (scopeEl && scopeEl.contains(anchorNode))
          : true;

        if (inScope) {
          try {
            const range = selection.getRangeAt(0);
            currentSelectionRange = range.cloneRange();
            const rect = range.getBoundingClientRect();
            hlPopup.style.display = "flex";
            hlPopup.style.top = (window.scrollY + rect.top - 45) + "px";
            hlPopup.style.left = (window.scrollX + rect.left + (rect.width / 2) - 75) + "px";
            return;
          } catch (e) { /* ignore */ }
        }
      }

      setTimeout(() => {
        const sel = window.getSelection();
        if (!sel || sel.isCollapsed) hlPopup.style.display = "none";
      }, 200);
    });
  }

  // Bọc từng text node (không rỗng) bên trong 1 node vào thẻ <mark> riêng, đi sâu vào
  // các thẻ khối lồng bên trong (vd <p>) thay vì bọc cả thẻ khối vào trong 1 <mark>.
  // Giúp tránh tạo <mark> chứa <p>/<div>... (HTML không hợp lệ, dễ gãy cấu trúc).
  function wrapTextNodesInMark(node, color) {
    if (!node) return;
    if (node.nodeType === 3) { // text node
      if (!node.textContent || node.textContent.trim().length === 0) return;
      if (!node.parentNode) return;
      const mark = document.createElement("mark");
      mark.className = "hl-" + color;
      node.parentNode.insertBefore(mark, node);
      mark.appendChild(node);
    } else if (node.nodeType === 1) { // element node
      if (node.tagName === "MARK") {
        // Đã có highlight sẵn (lồng do bôi chồng lên vùng cũ) -> đổi màu tại chỗ,
        // không lồng thêm <mark> nữa.
        node.className = "hl-" + color;
        return;
      }
      Array.from(node.childNodes).forEach(child => wrapTextNodesInMark(child, color));
    }
  }

  PETEngine.applyHighlight = function (color) {
    let range = currentSelectionRange;
    const selection = window.getSelection();
    if (selection && !selection.isCollapsed) range = selection.getRangeAt(0);
    if (!range) return;

    if (color === "remove") {
      const container = range.commonAncestorContainer;
      let markElem = container.nodeType === 3 ? container.parentElement : container;
      while (markElem && markElem.tagName !== "MARK" && markElem.parentElement) {
        markElem = markElem.parentElement;
      }
      if (markElem && markElem.tagName === "MARK") {
        // "Gỡ" thẻ <mark> nhưng GIỮ NGUYÊN toàn bộ nội dung bên trong (text, thẻ <p>,
        // ảnh...). Trước đây code dùng markElem.textContent rồi tạo 1 text node duy
        // nhất để thay thế -> làm MẤT hết cấu trúc HTML lồng bên trong (các đoạn văn
        // bị dồn thành 1 dòng liền, mất xuống dòng) nếu <mark> đó lỡ bọc qua nhiều
        // đoạn văn. Cách đúng là "unwrap": đưa từng node con ra ngoài rồi xoá <mark>.
        const parent = markElem.parentNode;
        while (markElem.firstChild) {
          parent.insertBefore(markElem.firstChild, markElem);
        }
        parent.removeChild(markElem);
        parent.normalize();
      }
    } else {
      try {
        // Nếu học sinh bôi đen 1 vùng chạy qua nhiều đoạn văn (<p>, <div>...), KHÔNG
        // bọc 1 thẻ <mark> duy nhất quanh toàn bộ (sẽ tạo ra <mark> chứa <p> bên trong
        // -> HTML không hợp lệ, và lúc xoá highlight sẽ làm hỏng cấu trúc). Thay vào
        // đó bọc <mark> riêng cho từng đoạn text nằm trong vùng chọn, giữ nguyên các
        // thẻ khối (<p>, ảnh...) ở nguyên vị trí.
        const fragment = range.extractContents();
        const topNodes = Array.from(fragment.childNodes);
        range.insertNode(fragment); // chèn lại nội dung gốc (chưa highlight) đúng vị trí cũ
        topNodes.forEach(node => wrapTextNodesInMark(node, color));
      } catch (e) { /* ignore */ }
    }
    if (selection) selection.removeAllRanges();
    const hlPopup = document.getElementById("hlPopup");
    if (hlPopup) hlPopup.style.display = "none";
    currentSelectionRange = null;
  };

  // ---------------------------------------------------------------------
  // ANSWER CHANGE + ANTI-SPAM
  // ---------------------------------------------------------------------
  PETEngine.onAnswerChange = function (qId) {
    const now = Date.now();
    if (!antiCheatBypassed && lastChangedQuestion !== null && lastChangedQuestion !== qId) {
      if ((now - lastChangeTimestamp) / 1000 < cfg.spamThresholdSeconds) {
        triggerSpamPenalty();
      }
    }
    lastChangedQuestion = qId;
    lastChangeTimestamp = now;
    validateAnswersState();
  };

  function triggerSpamPenalty() {
    spamViolations++;
    const overlay = document.getElementById("lockOverlay");
    const timerElem = document.getElementById("lockTimer");
    const titleElem = document.getElementById("lockTitle");
    if (!overlay) return;

    let lockSeconds = 5;
    if (spamViolations === 1) lockSeconds = 5;
    else if (spamViolations === 2) lockSeconds = 10;
    else if (spamViolations === 3) lockSeconds = 30;
    else if (spamViolations >= 4) {
      if (typeof cfg.clearAllAnswers === "function") cfg.clearAllAnswers();
      validateAnswersState();
      alert("⚠️ Vi phạm thao tác nhiều lần! Hệ thống đã xóa toàn bộ đáp án.");
      return;
    }

    if (titleElem) titleElem.textContent = `⚠️ CẢNH BÁO THAO TÁC QUÁ NHANH (LẦN ${spamViolations})`;
    if (timerElem) timerElem.textContent = lockSeconds;
    overlay.style.display = "flex";

    let remaining = lockSeconds;
    const interval = setInterval(() => {
      remaining--;
      if (timerElem) timerElem.textContent = remaining;
      if (remaining <= 0) {
        clearInterval(interval);
        overlay.style.display = "none";
      }
    }, 1000);
  }

  // ---------------------------------------------------------------------
  // VALIDATE STATE (nút Submit + thông báo trạng thái + cảnh báo trùng)
  // ---------------------------------------------------------------------
  function validateAnswersState() {
    if (!cfg || isLocked) return;
    const btnSubmit = document.getElementById("btnSubmit");
    const statusText = document.getElementById("statusText");
    const dupTooltip = document.getElementById("dupTooltip");
    const total = cfg.questionIds.length;

    const currentValues = cfg.questionIds.map(qId => cfg.getSelectedAnswer(qId));
    const answeredCount = currentValues.filter(v => v && v !== "").length;

    if (cfg.checkDuplicates) {
      const filled = currentValues.filter(v => v && v !== "");
      const hasDup = new Set(filled).size !== filled.length;
      if (hasDup) {
        if (btnSubmit) btnSubmit.disabled = true;
        if (dupTooltip) dupTooltip.style.display = "block";
        if (statusText) {
          statusText.textContent = "Phát hiện đáp án trùng lặp giữa các câu!";
          statusText.style.color = "#c53030";
        }
        return;
      } else if (dupTooltip) {
        dupTooltip.style.display = "none";
      }
    }

    if (!btnSubmit || !statusText) return;

    if (answeredCount === total) {
      btnSubmit.disabled = false;
      statusText.textContent = "Đã hoàn thành tất cả câu hỏi. Sẵn sàng nộp bài!";
      statusText.style.color = "var(--primary)";
    } else {
      btnSubmit.disabled = true;
      statusText.textContent = `Đã làm ${answeredCount}/${total} câu. Vui lòng hoàn thành tất cả.`;
      statusText.style.color = "var(--text-muted)";
    }
  }
  PETEngine.validateAnswersState = validateAnswersState;

  // ---------------------------------------------------------------------
  // CHECK ANSWERS
  // ---------------------------------------------------------------------
  function isAnswerCorrect(qId, val) {
    return typeof cfg.isCorrectMatch === "function"
      ? cfg.isCorrectMatch(qId, val)
      : (val === cfg.getCorrectAnswer(qId));
  }

  PETEngine.checkAnswers = function () {
    if (isLocked) return;
    attemptCount++;
    const results = {};
    let correctCount = 0;

    cfg.questionIds.forEach(qId => {
      const ok = isAnswerCorrect(qId, cfg.getSelectedAnswer(qId));
      results[qId] = ok;
      if (ok) correctCount++;
    });

    if (!firstSubmissionDataSent) {
      sendDataToGoogleSheets(correctCount);
      firstSubmissionDataSent = true;
    }

    const total = cfg.questionIds.length;
    if (correctCount === total) sendRedoCompleteSignal(); // gửi MỌI lần đạt 100%

    // Từ lần nộp thứ 2: hiện gợi ý ở các câu sai (giữ nguyên quy tắc cũ)
    if (attemptCount >= 2 && correctCount < total) {
      cfg.questionIds.forEach(qId => {
        if (!results[qId]) {
          const hintElem = document.getElementById("hint-" + qId);
          if (hintElem) hintElem.style.display = "block";
        }
      });
    }

    const now = new Date();
    lastResult = {
      correct: correctCount,
      total: total,
      results: results,
      dateText: now.toLocaleDateString("vi-VN"),
      durationText: startTime ? formatDuration(now - startTime) : "-",
    };

    setLocked(true);
    showResult();
  };

  // Khoá toàn bộ ô trả lời sau khi nộp (kể cả khi xem lại) cho tới khi bấm Làm lại
  function setLocked(locked) {
    isLocked = locked;
    document.body.classList.toggle("exercise-locked", locked);
    document.querySelectorAll("#partRenderTarget input, #partRenderTarget select, #partRenderTarget textarea")
      .forEach(el => { el.disabled = locked; });
  }

  // ---------------------------------------------------------------------
  // BẢNG KẾT QUẢ
  // ---------------------------------------------------------------------
  function showResult() {
    if (!lastResult) return;
    renderResultSummary();
    const all = lastResult.correct === lastResult.total;
    const emoji = document.getElementById("resultEmoji");
    const heading = document.getElementById("resultHeading");
    const big = document.getElementById("resultScoreBig");
    const note = document.getElementById("resultScoreNote");
    if (emoji) emoji.textContent = all ? "🎉" : "💪";
    if (heading) heading.textContent = all ? "HOÀN THÀNH XUẤT SẮC!" : "ĐÃ NỘP BÀI";
    if (big) big.textContent = `${lastResult.correct}/${lastResult.total}`;
    if (note) note.textContent = all
      ? "câu đúng — bạn đã đạt 100%!"
      : "câu đúng — cần đúng 100% để hoàn thành, hãy xem lại bài rồi làm lại nhé.";
    const modal = document.getElementById("resultModal");
    if (modal) modal.style.display = "block";
  }
  PETEngine.showResult = showResult;

  // ---------------------------------------------------------------------
  // XEM LẠI BÀI LÀM: câu đúng -> xanh + giải thích; câu sai -> đỏ, KHÔNG đáp án/giải thích
  // ---------------------------------------------------------------------
  function findQuestionElement(qId) {
    const selectors = [
      `input[name="q_${qId}"]`,
      `.ans-select[data-q="${qId}"]`,
      `.inline-gap-select[data-q="${qId}"]`,
      `#input_q_${qId}`,
    ];
    for (const sel of selectors) {
      const el = document.querySelector(sel);
      if (!el) continue;
      if (el.classList.contains("inline-gap-select")) return { el: el, inline: true };
      const card = el.closest(".mcq-card, .part1-item-card, .person-card, .gap-card");
      return { el: card || el, inline: false };
    }
    return null;
  }

  function explanationFor(qId) {
    const list = Array.isArray(cfg.explanation) ? cfg.explanation : [];
    return list.find(e => String(e.q) === String(qId)) || null;
  }

  function clearReviewDecorations() {
    document.querySelectorAll(".review-correct, .review-wrong").forEach(el => {
      el.classList.remove("review-correct", "review-wrong");
    });
    document.querySelectorAll(".review-explain, #reviewExplainList").forEach(el => el.remove());
  }

  PETEngine.enterReviewMode = function () {
    if (!lastResult) return;
    clearReviewDecorations();
    const resultModal = document.getElementById("resultModal");
    if (resultModal) resultModal.style.display = "none";

    const inlineItems = []; // Part 4: ô trống nằm giữa câu văn, giải thích gom vào cột phải

    cfg.questionIds.forEach(qId => {
      const found = findQuestionElement(qId);
      const ok = !!lastResult.results[qId];
      const exp = ok ? explanationFor(qId) : null;
      const html = ok
        ? `<div class="review-explain review-explain-correct">✅ <strong>Câu ${qId}: Đúng</strong>${exp ? ` — Đáp án: <strong>${exp.ans}</strong><br>${exp.key}` : ""}</div>`
        : `<div class="review-explain review-explain-wrong">❌ Câu ${qId}: chưa đúng</div>`;

      if (!found) return;
      found.el.classList.add(ok ? "review-correct" : "review-wrong");
      if (found.inline) {
        inlineItems.push(html);
      } else {
        found.el.insertAdjacentHTML("beforeend", html);
      }
    });

    if (inlineItems.length > 0) {
      const host = document.getElementById("rightPane") || document.getElementById("partRenderTarget");
      if (host) {
        host.insertAdjacentHTML("beforeend",
          `<div class="review-explain-list" id="reviewExplainList"><h3>Kết quả từng câu</h3>${inlineItems.join("")}</div>`);
      }
    }

    const btnSubmit = document.getElementById("btnSubmit");
    const btnShow = document.getElementById("btnShowResult");
    const btnRetry = document.getElementById("btnRetryFooter");
    const statusText = document.getElementById("statusText");
    if (btnSubmit) btnSubmit.style.display = "none";
    if (btnShow) btnShow.style.display = "";
    if (btnRetry) btnRetry.style.display = "";
    if (statusText) {
      statusText.textContent = "👁️ Đang xem lại bài làm — bài đã nộp nên không thể sửa đáp án.";
      statusText.style.color = "var(--primary)";
    }
    const dup = document.getElementById("dupTooltip");
    if (dup) dup.style.display = "none";

    document.querySelectorAll(".left-pane, .right-pane").forEach(p => { p.scrollTop = 0; });
    window.scrollTo(0, 0);
  };

  // ---------------------------------------------------------------------
  // LÀM LẠI (ngay tại trang, có bảng xác nhận)
  // ---------------------------------------------------------------------
  PETEngine.confirmRetry = function () {
    const overlay = document.getElementById("retryConfirmOverlay");
    if (overlay) overlay.style.display = "flex";
  };

  PETEngine.cancelRetry = function () {
    const overlay = document.getElementById("retryConfirmOverlay");
    if (overlay) overlay.style.display = "none";
  };

  // Xoá toàn bộ highlight (gỡ thẻ <mark>, giữ nguyên nội dung bên trong)
  function clearAllHighlights() {
    document.querySelectorAll("#partRenderTarget mark").forEach(mark => {
      const parent = mark.parentNode;
      if (!parent) return;
      while (mark.firstChild) parent.insertBefore(mark.firstChild, mark);
      parent.removeChild(mark);
      parent.normalize();
    });
    const hlPopup = document.getElementById("hlPopup");
    if (hlPopup) hlPopup.style.display = "none";
    currentSelectionRange = null;
  }

  PETEngine.doRetry = function () {
    PETEngine.cancelRetry();
    const resultModal = document.getElementById("resultModal");
    if (resultModal) resultModal.style.display = "none";

    clearReviewDecorations();
    clearAllHighlights();
    setLocked(false);
    if (typeof cfg.clearAllAnswers === "function") cfg.clearAllAnswers();

    startTime = new Date();          // tính lại thời lượng cho lượt làm mới
    lastChangedQuestion = null;      // tránh bị tính nhầm "thao tác quá nhanh"
    lastChangeTimestamp = 0;
    lastResult = null;

    const btnSubmit = document.getElementById("btnSubmit");
    const btnShow = document.getElementById("btnShowResult");
    const btnRetry = document.getElementById("btnRetryFooter");
    if (btnSubmit) btnSubmit.style.display = "";
    if (btnShow) btnShow.style.display = "none";
    if (btnRetry) btnRetry.style.display = "none";

    document.querySelectorAll(".left-pane, .right-pane").forEach(p => { p.scrollTop = 0; });
    window.scrollTo(0, 0);
    validateAnswersState();
  };

  PETEngine.closeModal = function () {
    const modalOverlay = document.getElementById("modalOverlay");
    if (modalOverlay) modalOverlay.style.display = "none";
  };

  // -----------------------------------------------------------------------
  // VOCABULARY PANEL (phrasal verbs / collocations / chunks)
  // Renderer gọi PETEngine.setVocabulary(data.vocabulary) sau khi init().
  // data.vocabulary (tùy chọn): [{ term, type, meaning, example }]
  //   type: "phrasal verb" | "collocation" | "chunk" | (khác)
  // -----------------------------------------------------------------------
  function vocabTypeBadge(type) {
    const t = (type || "").toLowerCase();
    if (t.includes("phrasal")) return { cls: "vocab-type-phrasal", label: "Phrasal verb" };
    if (t.includes("collocation")) return { cls: "vocab-type-collocation", label: "Collocation" };
    if (t.includes("chunk")) return { cls: "vocab-type-chunk", label: "Chunk" };
    return { cls: "vocab-type-other", label: type || "Từ vựng" };
  }

  PETEngine.setVocabulary = function (list) {
    const btn = document.getElementById("vocabBtn");
    const container = document.getElementById("vocabTableContainer");
    const items = Array.isArray(list) ? list.filter(v => v && v.term) : [];

    if (btn) btn.style.display = items.length > 0 ? "inline-block" : "none";
    if (!container) return;

    if (items.length === 0) {
      container.innerHTML = `<p class="vocab-empty">Chưa có từ vựng nổi bật được ghi chú cho bài này.</p>`;
      return;
    }

    container.innerHTML = `
      <table class="vocab-table">
        <thead><tr><th>Từ / cụm từ</th><th>Loại</th><th>Nghĩa</th><th>Ví dụ trong bài</th></tr></thead>
        <tbody>
          ${items.map(v => {
            const badge = vocabTypeBadge(v.type);
            return `
              <tr>
                <td><strong>${v.term}</strong></td>
                <td><span class="vocab-type-badge ${badge.cls}">${badge.label}</span></td>
                <td>${v.meaning || ""}</td>
                <td class="vocab-example">${v.example || ""}</td>
              </tr>
            `;
          }).join("")}
        </tbody>
      </table>
    `;
  };

  PETEngine.openVocabModal = function () {
    const overlay = document.getElementById("vocabModalOverlay");
    if (overlay) overlay.classList.add("show");
  };

  PETEngine.closeVocabModal = function () {
    const overlay = document.getElementById("vocabModalOverlay");
    if (overlay) overlay.classList.remove("show");
  };

  function formatDuration(ms) {
    const totalSeconds = Math.max(0, Math.round(ms / 1000));
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds % 60;
    if (minutes === 0) return `${seconds} giây`;
    return `${minutes} phút ${seconds} giây`;
  }

  function renderResultSummary() {
    const box = document.getElementById("resultSummaryBox");
    if (!box || !lastResult) return;
    box.innerHTML = `
      <div class="result-summary-item">
        <span class="label">📘 Bài tập</span>
        <span class="value">${cfg.exerciseName || "-"}</span>
      </div>
      <div class="result-summary-item">
        <span class="label">👤 Học sinh</span>
        <span class="value">${studentName || "-"}</span>
      </div>
      <div class="result-summary-item">
        <span class="label">📅 Ngày làm bài</span>
        <span class="value">${lastResult.dateText}</span>
      </div>
      <div class="result-summary-item">
        <span class="label">⏱️ Thời gian làm bài</span>
        <span class="value">${lastResult.durationText}</span>
      </div>
    `;
  }

  // ---------------------------------------------------------------------
  // GOOGLE SHEETS LOGGING
  // ---------------------------------------------------------------------
  function sendDataToGoogleSheets(firstScore) {
    if (!cfg.webhookUrl || cfg.webhookUrl.includes("YOUR_WEBHOOK_URL")) {
      console.warn("Chưa cấu hình Google Webhook URL hợp lệ.");
      return;
    }
    const total = cfg.questionIds.length;
    const payload = {
      startTime: startTime ? startTime.toLocaleString("vi-VN") : "",
      endTime: new Date().toLocaleString("vi-VN"),
      exerciseName: cfg.exerciseName,
      studentName: studentName + (isTeacher ? " [TEST]" : ""),
      studentCode: studentCodeUsed,
      firstScore: `${firstScore}/${total}`,
      attemptCount: attemptCount,
      tabSwitchCount: tabSwitchCount,
      status: firstScore === total ? "Hoàn thành 100% lần 1" : "Đã nộp lần 1 (Đang làm lại)",
    };

    fetch(cfg.webhookUrl, {
      method: "POST",
      mode: "no-cors",
      headers: { "Content-Type": "text/plain;charset=utf-8" },
      body: JSON.stringify(payload),
    })
      .then(() => console.log("Đã gửi dữ liệu thành công tới Google Sheets!"))
      .catch(err => console.log("Google Sheets logging error: ", err));
  }

  // Tín hiệu riêng: học sinh vừa đạt 100% ở bài này (dùng để tự xoá cờ "cần làm lại"
  // do Full Test đánh dấu trước đó). Gửi MỌI lần đạt 100%, không giới hạn 1 lần.
  function sendRedoCompleteSignal() {
    if (!cfg.webhookUrl || !cfg.exerciseId || isTeacher) return; // giáo viên không tính vào tiến trình học sinh
    const payload = {
      recordType: "redo_complete",
      studentCode: studentCodeUsed,
      studentName: studentName,
      exerciseId: cfg.exerciseId,
      completedAt: new Date().toLocaleString("vi-VN"),
    };
    fetch(cfg.webhookUrl, {
      method: "POST",
      mode: "no-cors",
      headers: { "Content-Type": "text/plain;charset=utf-8" },
      body: JSON.stringify(payload),
    }).catch(err => console.log("Redo-complete logging error: ", err));
  }

  // ---------------------------------------------------------------------
  // BANNER NHẮC LÀM LẠI (tra cứu theo mã học sinh sau khi đăng nhập)
  // ---------------------------------------------------------------------
  async function checkPendingRedo() {
    if (isTeacher || !studentCodeUsed || !cfg.webhookUrl) return;
    try {
      const res = await fetch(`${cfg.webhookUrl}?studentCode=${encodeURIComponent(studentCodeUsed)}`);
      if (!res.ok) return;
      const data = await res.json();
      const pending = (data.pending || []).filter(id => id !== cfg.exerciseId); // không tự nhắc lại đúng bài đang làm
      if (pending.length === 0) return;
      renderRedoBanner(pending);
    } catch (err) {
      console.warn("Không tra được danh sách cần làm lại:", err);
    }
  }

  // Nút test riêng cho giáo viên — hiện NGUYÊN VĂN phản hồi từ Apps Script để debug,
  // không nuốt lỗi âm thầm như checkPendingRedo() ở trên.
  PETEngine.testRedoLookup = async function () {
    const testCode = prompt("Nhập mã học sinh cần tra cứu (vd: 72013NT):", studentCodeUsed || "");
    if (!testCode) return;
    const url = `${cfg.webhookUrl}?studentCode=${encodeURIComponent(testCode)}`;
    try {
      const res = await fetch(url);
      const rawText = await res.text();
      alert(`URL đã gọi:\n${url}\n\nHTTP status: ${res.status}\n\nPhản hồi thô nhận được:\n${rawText}`);
    } catch (err) {
      alert(`LỖI khi gọi: ${err.message}\n\nURL đã gọi:\n${url}`);
    }
  };

  function renderRedoBanner(pendingIds) {
    const container = document.getElementById("mainApp");
    if (!container) return;
    const banner = document.createElement("div");
    banner.id = "redoBanner";
    banner.style.cssText = "background:#fff3e1;border-bottom:2px solid #f6ad55;padding:12px 20px;font-size:13.5px;color:#9a6a1c;display:flex;align-items:center;gap:10px;flex-wrap:wrap;";
    const linksHtml = pendingIds.map(id => `<a href="bai-tap-doc.html?id=${id}" style="color:#c05621;font-weight:700;text-decoration:underline;">${id}</a>`).join(", ");
    banner.innerHTML = `⏳ <b>Bạn còn ${pendingIds.length} Part từ lần thi Full Test trước chưa làm lại đúng 100%:</b> ${linksHtml}`;
    container.insertBefore(banner, container.firstChild);
  }

  PETEngine.changeWebhookUrl = function () {
    const newUrl = prompt("Nhập Google Apps Script Webhook URL mới:", cfg.webhookUrl);
    if (newUrl !== null && newUrl.trim() !== "") {
      cfg.webhookUrl = newUrl.trim();
      alert("Đã cập nhật Webhook URL thành công!");
    }
  };

  // ---------------------------------------------------------------------
  // TEACHER TOOLS
  // ---------------------------------------------------------------------
  // Auto-fill tổng quát cho mọi partType:
  //  - isCorrect = true  -> điền đúng hết
  //  - isCorrect = false -> cố tình điền SAI 2 câu đầu tiên, còn lại điền đúng
  PETEngine.teacherAutoFill = function (isCorrect) {
    if (isLocked) { alert("Bài đã nộp và đang khoá. Bấm Làm lại bài trước khi Auto-Fill."); return; }
    const tempBypass = antiCheatBypassed;
    antiCheatBypassed = true;

    cfg.questionIds.forEach((qId, index) => {
      let targetVal = cfg.getCorrectAnswer(qId);
      if (!isCorrect && index < 2 && typeof cfg.getAlternateAnswer === "function") {
        targetVal = cfg.getAlternateAnswer(qId);
      }
      cfg.setAnswerValue(qId, targetVal);
    });

    validateAnswersState();
    antiCheatBypassed = tempBypass;
  };

  PETEngine.toggleAntiCheat = function () {
    antiCheatBypassed = !antiCheatBypassed;
    alert("Anti-Cheat / Anti-Spam: " + (antiCheatBypassed ? "ĐÃ TẮT" : "ĐÃ BẬT"));
  };

  // ---------------------------------------------------------------------
  window.PETEngine = PETEngine;
})(window, document);

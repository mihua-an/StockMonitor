// A versioned setting on a settings page: its write (PUT with expected_revision), and the section that reads, edits and
// saves one, with the same record and the same words on every page.
// Apart from settings_ui.js, which the page-independent motion and message code imports: that one reaches no API.
import { apiGet, apiJsonPut } from "./api.js";
import { setNote, showToast } from "./settings_ui.js";
import { inFlight, runSingleFlight } from "./user_action.js";
import { $ } from "./utility.js";

/** What the settings service said is wrong: each problem's message (or its code and service), "" when it named none. */
export function describeSettingsProblems(problems) {
  return (problems || []).map((p) => p.message || `${p.code}${p.service_id ? ` (${p.service_id})` : ""}`).join("；");
}

/** Save `values` over revision `expectedRevision` of the setting at `path`. A refusal or a failed request goes to
 *  `recordFailure("saving", target, detail)` and is answered, never thrown: {ok, conflict (another window saved first),
 *  result, text (the message for the user, starting with `label` when there is one)}. */
export async function saveVersionedSetting({ path, expectedRevision, values, label = "", recordFailure }) {
  const target = `PUT ${path}`;
  try {
    const result = await apiJsonPut(path, { expected_revision: expectedRevision ?? null, values, summary: "settings page" });
    if (result?.ok) return { ok: true, conflict: false, result, text: "" };
    recordFailure("saving", target, result);
    const conflict = result?.error === "REVISION_CONFLICT";
    return { ok: false, conflict, result, text: conflict
      ? `${label}保存衝突：其他視窗已保存新版本，已重新載入，請確認後再保存`
      : `${label}保存失敗：${describeSettingsProblems(result?.problems) || result?.error || "未知錯誤"}` };
  } catch (error) {
    recordFailure("saving", target, error);
    return { ok: false, conflict: false, result: null, text: `${label}保存失敗：${error?.message || error}` };
  }
}

/**
 * One section of a settings page that edits one versioned setting: read when the page opens, saved by its button over
 * the revision read, read again after every save. Each visit of the page is a generation: what one visit started never
 * writes into the next. Every failure shown is also a record (the window's console warnings land in the run's
 * error.log). `path`: GET and PUT; `name`: the section in those records; `label`: what a failed save names; `button`
 * and `message`: element ids of 儲存 and of the note beside it; `savedText`: the toast. The page gives:
 *   values()        what 儲存 writes;
 *   render()        fills the controls from `config`;
 *   update()        儲存's state, drawn again when a save starts and ends;
 *   problem()       what is wrong with the answer just read, "" when nothing;
 *   loaded(shown)   more to read after the setting; `shown()`: the visit is still on screen.
 */
export function createVersionedSection({ path, name, label = "", button, message, savedText, values, render, update,
  problem = () => "", loaded = async () => {} }) {
  let generation = 0;
  let config = null;

  const recordFailure = (operation, target, detail) => console.warn(`[settings/${name}: ${operation} ${target}] failed`, detail);
  // An error stays beside 儲存 until the next save; a success floats.
  const setMessage = (text, isError = false) => setNote($(message), text, isError);

  async function load(gen) {
    const result = await apiGet(path);
    if (gen !== generation) return;
    config = result?.ok ? result : null;
    if (!config) {
      recordFailure("reading", `GET ${path}`, result?.error ?? result);
      setMessage(`讀取失敗：${result?.error || "設定服務沒有回應"}`, true);
    } else {
      const wrong = problem();
      if (wrong) setMessage(wrong, true);
    }
    render();
    await loaded(() => gen === generation);
  }

  async function save(gen) {
    const outcome = await saveVersionedSetting({ path, expectedRevision: config?.pointer?.latest, values: values(), label, recordFailure });
    if (gen !== generation) return;
    if (outcome.ok) showToast(savedText);
    else setMessage(outcome.text, true);
    await load(gen);
  }

  function failed(gen, operation, error) {
    recordFailure(operation, `GET ${path}`, error);
    if (gen === generation) setMessage(`讀取失敗：${error?.message || error}`, true);
  }

  // One save at a time: a second click while one is on its way joins it instead of sending the same revision again.
  function onSave() {
    const gen = generation, node = $(button);
    setMessage("");
    const flight = runSingleFlight(node, () => save(gen));
    update();
    flight.catch((error) => failed(gen, "reloading after saving", error)).then(() => { if (gen === generation) update(); });
  }

  return {
    /** The setting as last read (GET `path`), null when it could not be. */
    get config() { return config; },
    /** A save is on its way. */
    get saving() { return inFlight($(button)); },
    setMessage,
    recordFailure,
    open() {
      generation += 1;
      const gen = generation;
      $(button)?.addEventListener("click", onSave);
      load(gen).catch((error) => failed(gen, "reading", error));
    },
    close() { generation += 1; },
  };
}

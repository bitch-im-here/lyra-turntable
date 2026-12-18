import type { PanelId } from "../features/feature-dock";
import type { AskPrompt } from "../features/playlist";
import { S } from "../shared/i18n";

export function AppModals({
  dropping,
  confirmNav,
  onCancelNav,
  onConfirmNav,
  ask,
  setAsk,
}: {
  dropping: boolean;
  confirmNav: PanelId | null;
  onCancelNav: () => void;
  onConfirmNav: (target: PanelId) => void;
  ask: AskPrompt;
  setAsk: (a: AskPrompt) => void;
}) {
  return (
    <>
      {dropping && <div className="dropzone">Drop to add to playlist</div>}

      {confirmNav && (
        <div className="modal" onClick={onCancelNav}>
          <div className="dialog" role="alertdialog" aria-label={S.discardTitle} onClick={(e) => e.stopPropagation()}>
            <h2>{S.discardTitle}</h2>
            <p className="dlg-body">{S.discardBody}</p>
            <div className="dlgbtns">
              <button type="button" className="ghost" onClick={onCancelNav}>{S.discardCancel}</button>
              <button type="button" className="primary" onClick={() => onConfirmNav(confirmNav)}>{S.discardConfirm}</button>
            </div>
          </div>
        </div>
      )}

      {ask && (
        <div className="modal" onClick={() => setAsk(null)}>
          <form className="dialog" onClick={(e) => e.stopPropagation()} onSubmit={(e) => { e.preventDefault(); ask.done(ask.value); setAsk(null); }}>
            <h2>{ask.title}</h2>
            <label htmlFor="askv">{ask.label}</label>
            <input id="askv" autoFocus value={ask.value} onChange={(e) => setAsk({ ...ask, value: e.target.value })} onFocus={(e) => e.target.select()} />
            <div className="dlgbtns">
              <button type="button" className="ghost" onClick={() => setAsk(null)}>Cancel</button>
              <button type="submit" className="primary">{ask.ok}</button>
            </div>
          </form>
        </div>
      )}
    </>
  );
}

// Placeholder right-panel for features whose engine is not merged into this
// worktree yet (Crossfeed, ReplayGain, Signal path — feat-engine-002). The menu
// entry still opens a real panel so the layout and navigation are complete; the
// panel is wired to the engine in a later run.

import { MenuIcon, type IconKey } from "./icons";
import { S } from "../strings";

export function ComingSoon({ title, icon }: { title: string; icon: IconKey }) {
  return (
    <section className="featpanel coming-soon" aria-label={title}>
      <header className="featpanel-head">
        <p className="kicker">{title}</p>
        <h1 className="featpanel-title">{S.comingSoonTitle}</h1>
      </header>
      <div className="coming-soon-body">
        <span className="coming-soon-ico"><MenuIcon name={icon} size={48} /></span>
        <p>{S.comingSoonBody}</p>
      </div>
    </section>
  );
}

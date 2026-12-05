/**
 * Every console page opens the same way: where you are (breadcrumbs), what this page is (title and a
 * line or quiet facts under it), and the page's own actions at the trailing edge. The one orange
 * action of a page, when it has one, is the last of those actions.
 */
import type { ReactNode } from "react";

export interface Crumb {
  label: string;
  href: string;
}

interface Props {
  crumbs?: Crumb[];
  title: string;
  /** One sentence saying what the page is for. */
  description?: ReactNode;
  /** Quiet facts beside each other under the title: state, side, counts. */
  meta?: ReactNode;
  actions?: ReactNode;
  /** Opens a crumb inside the console without a page load. */
  onCrumb?: (href: string) => void;
}

export function PageHeader({ crumbs = [], title, description, meta, actions, onCrumb }: Props) {
  return (
    <header className="page-header">
      {crumbs.length > 0 && (
        <nav className="crumbs" aria-label="Breadcrumb">
          <ol>
            {crumbs.map((c) => (
              <li key={c.href}>
                <a
                  href={c.href}
                  onClick={(event) => {
                    if (!onCrumb || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
                    event.preventDefault();
                    onCrumb(c.href);
                  }}
                >
                  {c.label}
                </a>
              </li>
            ))}
            <li aria-current="page">{title}</li>
          </ol>
        </nav>
      )}
      <div className="page-header-row">
        <div className="page-heading">
          <h1 className="page-title">{title}</h1>
          {description && <p className="page-description">{description}</p>}
          {meta && <div className="page-meta">{meta}</div>}
        </div>
        {actions && <div className="page-actions">{actions}</div>}
      </div>
    </header>
  );
}

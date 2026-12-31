import React from "react";
import { Search } from "lucide-react";

// Shared page layout: see docs/UI.md.

export function PageShell({ children, className = "", innerClassName = "", ...props }) {
  return (
    <div className={"pb-view scroll-thin page-shell" + (className ? " " + className : "")} {...props}>
      <div className={"pb-view-inner page-shell-inner" + (innerClassName ? " " + innerClassName : "")}>{children}</div>
    </div>
  );
}

export function PageHeader({ icon: Icon, title, subtitle, actions, back, as: Tag = "h1", className = "", ...props }) {
  return (
    <header className={"page-header" + (className ? " " + className : "")} {...props}>
      {back}
      <div className="page-header-text">
        <Tag className="page-title">
          {Icon && <Icon size={16} strokeWidth={1.75} aria-hidden="true" />}
          <span className="page-title-text">{title}</span>
        </Tag>
        {subtitle ? <p className="page-subtitle">{subtitle}</p> : null}
      </div>
      {actions ? <div className="page-header-actions">{actions}</div> : null}
    </header>
  );
}

export function PageSubnav({ label, items, value, onChange }) {
  return (
    <nav className="page-subnav subnav-tabs" role="tablist" aria-label={label}>
      {items.map((v) => {
        const Icon = v.icon;
        return (
          <button
            key={v.id}
            type="button"
            role="tab"
            aria-selected={value === v.id}
            data-subnav={v.id}
            onClick={() => onChange?.(v.id)}
            className="subnav-btn mono"
            {...(v.tabProps || {})}
          >
            {Icon && <Icon size={12} strokeWidth={1.75} className="shrink-0" />}
            {v.label}
            {v.count != null && <span className="subnav-count" {...(v.countData || {})}>{v.count}</span>}
          </button>
        );
      })}
    </nav>
  );
}

export function PageToolbar({ children, className = "", ...props }) {
  return <div className={"page-toolbar" + (className ? " " + className : "")} {...props}>{children}</div>;
}

export function PageSearch({ value, onChange, placeholder, label, className = "", ...props }) {
  return (
    <label className={"page-search" + (className ? " " + className : "")}>
      <Search size={14} strokeWidth={1.75} aria-hidden="true" />
      <input value={value} onChange={onChange} placeholder={placeholder} aria-label={label || placeholder} {...props} />
    </label>
  );
}

export function EmptyState({ icon: Icon, title, children, action, className = "", ...props }) {
  return (
    <div className={"glass sw-empty page-empty" + (className ? " " + className : "")} {...props}>
      {Icon && <Icon size={18} strokeWidth={1.75} className="page-empty-icon" aria-hidden="true" />}
      {title ? <div className="page-empty-title">{title}</div> : null}
      {children ? <p className="page-empty-text">{children}</p> : null}
      {action}
    </div>
  );
}

export function DetailHeader({ back, icon: Icon, title, status, meta, actions, as: Tag = "h1", className = "", ...props }) {
  return (
    <header className={"detail-header" + (className ? " " + className : "")} {...props}>
      {back ? <div className="detail-back">{back}</div> : null}
      <div className="page-header detail-header-row">
        <div className="page-header-text">
          <div className="detail-title-row">
            <Tag className="page-title">
              {Icon && <Icon size={16} strokeWidth={1.75} aria-hidden="true" />}
              <span className="page-title-text">{title}</span>
            </Tag>
            {status ? <span className="detail-status">{status}</span> : null}
          </div>
          {meta ? <p className="page-subtitle">{meta}</p> : null}
        </div>
        {actions ? <div className="page-header-actions">{actions}</div> : null}
      </div>
    </header>
  );
}

export function DetailBack({ children, ...props }) {
  return (
    <button type="button" className="detail-back-btn" {...props}>
      {children}
    </button>
  );
}

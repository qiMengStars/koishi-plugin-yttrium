import type {
  MediaDataUriMap,
  ReportQuoteGroup,
  ReportQuoteLine,
  ReportTopicModel,
  ReportViewModel,
  TopicCategory,
} from '../types'
import { escapeHtml, sanitizeHttpUrl } from '../utils/sanitize'
import { formatTimeHm } from '../summary/preprocess'

const CATEGORY_THEME: Record<TopicCategory, { accent: string; soft: string; label: string }> = {
  tech: { accent: '#3B5B7C', soft: '#F1F5FA', label: '技术工具' },
  game: { accent: '#446E5D', soft: '#F0F6F3', label: '游戏攻略' },
  fun: { accent: '#9A6048', soft: '#FAF3F0', label: '整活二创' },
  mood: { accent: '#6B5B80', soft: '#F5F2F9', label: '深夜闲谈' },
  life: { accent: '#7F694B', soft: '#F8F5EF', label: '日常吃喝' },
  other: { accent: '#4F6276', soft: '#F2F5F8', label: '群聊话题' },
}

export const EDITORIAL_BASE_CSS = `
  * { box-sizing: border-box; margin: 0; padding: 0; }
  :root {
    --bg: #F3F5F8;
    --card: #FFFFFF;
    --ink: #1C2331;
    --muted: #667085;
    --subtle: #8C96A6;
    --line: #E4E8EF;
    --accent: #3B5B7C;
    --accent-soft: #EDF3F8;
    --quote-bg: #F7F9FC;
    --chip-bg: #F1F4F8;
  }
  html, body {
    background: var(--bg);
    color: var(--ink);
    font-family: "Noto Sans CJK SC", "Noto Sans SC", "Source Han Sans SC", sans-serif;
    -webkit-font-smoothing: antialiased;
    font-size: 13px;
    line-height: 1.56;
  }
  .page-canvas {
    width: 420px;
    background: var(--bg);
    padding: 15px 13px 18px;
  }
  .masthead {
    background: var(--card);
    border: 1px solid var(--line);
    border-radius: 16px;
    padding: 15px 15px 13px;
    margin-bottom: 10px;
    border-top: 3px solid var(--accent);
  }
  .masthead-top {
    display: flex;
    align-items: center;
    gap: 10px;
    margin-bottom: 10px;
  }
  .guild-avatar {
    width: 34px;
    height: 34px;
    border-radius: 10px;
    object-fit: cover;
    background: var(--accent-soft);
    border: 1px solid var(--line);
    flex-shrink: 0;
  }
  .guild-avatar-fallback {
    width: 34px;
    height: 34px;
    border-radius: 10px;
    background: var(--accent);
    color: #fff;
    font-weight: 700;
    font-size: 14px;
    display: flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
  }
  .masthead-meta { min-width: 0; flex: 1; }
  .masthead-guild {
    font-size: 12px;
    font-weight: 700;
    color: var(--muted);
    line-height: 1.25;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .masthead-sub {
    font-size: 10.5px;
    color: var(--subtle);
    margin-top: 1px;
  }
  .brand-pill {
    font-size: 9.5px;
    font-weight: 700;
    letter-spacing: 0.06em;
    color: var(--accent);
    background: var(--accent-soft);
    border-radius: 999px;
    padding: 3px 8px;
    flex-shrink: 0;
  }
  .masthead-headline {
    font-size: 16px;
    font-weight: 800;
    color: var(--ink);
    line-height: 1.38;
    margin-bottom: 8px;
    word-break: break-word;
  }
  .overview-deck {
    font-size: 12.2px;
    color: #364152;
    line-height: 1.62;
    background: #F6F8FB;
    border-left: 3px solid var(--accent);
    border-radius: 0 9px 9px 0;
    padding: 8px 10px;
    margin-bottom: 10px;
  }
  .metrics-row {
    display: flex;
    gap: 7px;
    margin-bottom: 9px;
  }
  .metric-box {
    flex: 1;
    background: var(--quote-bg);
    border: 1px solid var(--line);
    border-radius: 9px;
    padding: 5px 6px;
    text-align: center;
  }
  .metric-val {
    font-size: 14.5px;
    font-weight: 800;
    color: var(--accent);
    line-height: 1.2;
  }
  .metric-lbl {
    font-size: 10px;
    color: var(--muted);
  }
  .sparkline-wrap {
    margin: 6px 0 9px;
    padding: 8px 10px 6px;
    background: var(--quote-bg);
    border: 1px solid var(--line);
    border-radius: 10px;
  }
  .sparkline-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    font-size: 10px;
    color: var(--muted);
    margin-bottom: 5px;
  }
  .sparkline-peak {
    color: var(--accent);
    font-weight: 700;
    background: var(--accent-soft);
    border-radius: 999px;
    padding: 1px 6px;
  }
  .sparkline-bars {
    display: flex;
    align-items: flex-end;
    gap: 3px;
    height: 36px;
  }
  .spark-bar {
    flex: 1;
    background: #CFD9E4;
    border-radius: 2px 2px 0 0;
    min-height: 3px;
  }
  .spark-bar.peak { background: var(--accent); }
  .spark-midnight-sep {
    width: 1px;
    height: 100%;
    background: repeating-linear-gradient(to bottom, #B4C0CE 0 3px, transparent 3px 6px);
    flex: 0 0 1px;
    margin: 0 1px;
  }
  .sparkline-axis {
    display: flex;
    justify-content: space-between;
    font-size: 9px;
    color: var(--subtle);
    margin-top: 4px;
  }
  .speakers-strip {
    display: flex;
    flex-direction: column;
    gap: 5px;
    padding-top: 8px;
    border-top: 1px dashed var(--line);
  }
  .speakers-title {
    font-size: 10px;
    font-weight: 700;
    color: var(--muted);
    letter-spacing: 0.03em;
  }
  .speaker-row {
    display: flex;
    align-items: center;
    gap: 7px;
    font-size: 11px;
  }
  .speaker-ava {
    width: 20px;
    height: 20px;
    border-radius: 50%;
    object-fit: cover;
    border: 1px solid var(--line);
    flex-shrink: 0;
  }
  .speaker-ava-fallback {
    width: 20px;
    height: 20px;
    border-radius: 50%;
    background: var(--accent-soft);
    color: var(--accent);
    font-size: 9.5px;
    font-weight: 700;
    display: flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
  }
  .speaker-name {
    width: 88px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    color: var(--ink);
    font-weight: 600;
    flex-shrink: 0;
  }
  .speaker-track {
    flex: 1;
    height: 6px;
    background: #EAEEF3;
    border-radius: 999px;
    overflow: hidden;
  }
  .speaker-fill {
    height: 100%;
    background: var(--accent);
    border-radius: 999px;
    opacity: 0.78;
  }
  .speaker-count {
    width: 28px;
    text-align: right;
    font-size: 10.5px;
    color: var(--muted);
    font-weight: 700;
    flex-shrink: 0;
  }
  .cont-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 0 4px 8px;
    margin-bottom: 10px;
    border-bottom: 1px solid var(--line);
    font-size: 11px;
    color: var(--muted);
  }
  .cont-header strong {
    color: var(--ink);
    font-weight: 700;
    max-width: 250px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .card-slot { margin-bottom: 10px; }
  .phase-divider {
    display: flex;
    align-items: center;
    gap: 8px;
    margin: 2px 2px 8px;
    font-size: 10px;
    font-weight: 700;
    color: var(--muted);
    letter-spacing: 0.04em;
  }
  .phase-divider::before,
  .phase-divider::after {
    content: "";
    flex: 1;
    height: 1px;
    background: #D9DFE8;
  }
  .topic-card {
    background: var(--card);
    border: 1px solid var(--line);
    border-top: 2.5px solid var(--t-accent, var(--accent));
    border-radius: 13px;
    padding: 12px 13px 11px;
  }
  .topic-card.tier-hero {
    border-top-width: 3.5px;
    background: linear-gradient(180deg, var(--t-soft, #EDF3F8) 0%, #FFFFFF 44px);
    padding: 13px 14px 12px;
  }
  .topic-card.tier-compact {
    padding: 10px 12px 10px;
    border-top-width: 2px;
    background: #FFFFFF;
  }
  .eyebrow-row {
    display: flex;
    align-items: center;
    gap: 5px;
    flex-wrap: wrap;
    margin-bottom: 5px;
  }
  .hero-badge {
    font-size: 9.5px;
    font-weight: 800;
    color: #fff;
    background: var(--t-accent, var(--accent));
    border-radius: 5px;
    padding: 1px 6px;
    letter-spacing: 0.04em;
  }
  .cat-pill {
    font-size: 9.5px;
    font-weight: 700;
    color: var(--t-accent, var(--accent));
    background: var(--t-soft, var(--accent-soft));
    border-radius: 5px;
    padding: 1px 6px;
  }
  .tag-row {
    display: flex;
    flex-wrap: wrap;
    gap: 4px;
    margin-top: 8px;
  }
  .mini-tag {
    font-size: 9.5px;
    color: var(--muted);
    background: #F3F5F8;
    border-radius: 5px;
    padding: 1px 5px;
  }
  .topic-head {
    display: flex;
    align-items: flex-start;
    gap: 7px;
    margin-bottom: 6px;
  }
  .topic-num {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-width: 20px;
    height: 20px;
    padding: 0 5px;
    border-radius: 6px;
    background: var(--t-accent, var(--accent));
    color: #fff;
    font-size: 10.5px;
    font-weight: 700;
    margin-top: 1px;
    flex-shrink: 0;
  }
  .topic-title {
    font-size: 14px;
    font-weight: 700;
    color: var(--ink);
    line-height: 1.35;
    word-break: break-word;
  }
  .tier-hero .topic-title { font-size: 15px; font-weight: 800; }
  .tier-compact .topic-title { font-size: 13.4px; }
  .topic-meta-bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
    margin: 0 0 8px 0;
    padding-bottom: 6px;
    border-bottom: 1px dashed var(--line);
  }
  .meta-left {
    display: flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
  }
  .avatar-stack {
    display: flex;
    align-items: center;
    flex-shrink: 0;
  }
  .stack-ava, .stack-ava-fb {
    width: 19px;
    height: 19px;
    border-radius: 50%;
    border: 1.5px solid #fff;
    object-fit: cover;
    margin-left: -6px;
    background: #DCE4EE;
    box-shadow: 0 0 0 0.5px rgba(0,0,0,0.06);
  }
  .stack-ava:first-child, .stack-ava-fb:first-child { margin-left: 0; }
  .stack-ava-fb {
    color: var(--t-accent, var(--accent));
    font-size: 9px;
    font-weight: 700;
    display: inline-flex;
    align-items: center;
    justify-content: center;
  }
  .topic-meta-text {
    font-size: 10.5px;
    color: var(--subtle);
    white-space: nowrap;
  }
  .topic-heat-pill {
    font-size: 10px;
    font-weight: 700;
    color: var(--t-accent, var(--accent));
    background: var(--t-soft, var(--accent-soft));
    border-radius: 999px;
    padding: 1px 7px;
    flex-shrink: 0;
  }
  .topic-summary {
    font-size: 12.6px;
    color: #2B3444;
    line-height: 1.62;
    word-break: break-word;
    text-wrap: pretty;
  }
  .highlight-list {
    list-style: none;
    margin-top: 8px;
    display: flex;
    flex-direction: column;
    gap: 6px;
    padding-left: 2px;
  }
  .highlight-item {
    display: flex;
    align-items: flex-start;
    gap: 7px;
    font-size: 12.3px;
    color: #263041;
    line-height: 1.56;
    padding: 1px 0;
    text-wrap: pretty;
  }
  .highlight-dot {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: var(--t-accent, var(--accent));
    margin-top: 6px;
    flex-shrink: 0;
  }
  .mini-timeline {
    display: flex;
    flex-direction: column;
    gap: 6px;
    border-left: 2px solid var(--t-soft, #DCE5EE);
    margin-left: 4px;
    padding-left: 10px;
  }
  .tl-row {
    display: flex;
    align-items: flex-start;
    gap: 7px;
    font-size: 12.3px;
    line-height: 1.56;
    color: #2C3545;
    text-wrap: pretty;
  }
  .tl-time {
    font-size: 10px;
    font-weight: 700;
    font-variant-numeric: tabular-nums;
    color: var(--t-accent, var(--accent));
    background: var(--t-soft, var(--accent-soft));
    border-radius: 4px;
    padding: 1px 5px;
    margin-top: 2px;
    flex-shrink: 0;
    white-space: nowrap;
  }
  .brief-split {
    display: flex;
    gap: 10px;
    align-items: flex-start;
  }
  .brief-split .topic-summary { flex: 1; min-width: 0; font-size: 12.2px; }
  .media-figure {
    position: relative;
    margin: 0;
    display: block;
    flex-shrink: 0;
  }
  .media-credit {
    position: absolute;
    right: 4px;
    bottom: 4px;
    max-width: calc(100% - 8px);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    background: rgba(18, 24, 34, 0.64);
    color: #FFFFFF;
    font-size: 8.8px;
    line-height: 1.3;
    padding: 1.5px 5px;
    border-radius: 4px;
    font-weight: 500;
  }
  .brief-caption {
    width: 88px;
    margin-top: 3px;
    font-size: 9px;
    line-height: 1.3;
    color: var(--subtle);
    text-align: center;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .brief-thumb {
    width: 88px;
    height: 88px;
    border-radius: 9px;
    object-fit: cover;
    border: 1px solid var(--line);
    display: block;
    background: var(--quote-bg);
  }
  .inline-person {
    display: inline-flex;
    align-items: center;
    gap: 2.5px;
    background: var(--p-bg, var(--t-soft, #F1F4F8));
    border-radius: 999px;
    padding: 0 5.5px 0 2px;
    margin: 0 1px;
    vertical-align: middle;
    position: relative;
    top: -0.75px;
    font-size: 11.4px;
    font-weight: 600;
    color: var(--p-ink, var(--t-accent, var(--accent)));
    line-height: 1.36;
    white-space: nowrap;
  }
  .at-sign {
    font-weight: 700;
    opacity: 0.85;
    margin-left: 1.5px;
    margin-right: 0.5px;
  }
  .inline-ava {
    width: 13px;
    height: 13px;
    border-radius: 50%;
    object-fit: cover;
    display: block;
    flex-shrink: 0;
  }
  .quote-editorial .inline-person,
  .dlg-bubble .inline-person {
    font-size: 11px;
    line-height: 1.32;
    background: rgba(255, 255, 255, 0.88);
    box-shadow: inset 0 0 0 0.75px rgba(28, 35, 49, 0.08);
  }
  .inline-file {
    display: inline-flex;
    align-items: center;
    gap: 3px;
    background: #F8F6F2;
    border: 1px solid #EAE4DA;
    color: #5F4F35;
    border-radius: 5px;
    padding: 0 5px;
    margin: 0 1px;
    font-size: 11.1px;
    font-weight: 600;
    line-height: 1.35;
    vertical-align: middle;
    position: relative;
    top: -0.5px;
    white-space: nowrap;
  }
  .inline-file-dot {
    width: 5px;
    height: 5px;
    border-radius: 1.5px;
    background: #A4834E;
    flex-shrink: 0;
  }
  .inline-cmd {
    display: inline-block;
    background: #F7F5FA;
    border: 1px solid #E7E1F0;
    color: #5A4974;
    border-radius: 5px;
    padding: 0 4.5px;
    margin: 0 1px;
    font-size: 11px;
    font-weight: 600;
    line-height: 1.35;
    vertical-align: middle;
    position: relative;
    top: -0.5px;
    white-space: nowrap;
  }
  .inline-time {
    display: inline-block;
    background: #F1F4F8;
    color: #4E6074;
    border-radius: 4px;
    padding: 0 4px;
    margin-right: 2px;
    font-size: 10.3px;
    font-weight: 700;
    font-variant-numeric: tabular-nums;
    line-height: 1.36;
    white-space: nowrap;
  }
  .time-lead { white-space: nowrap; }
  .media-grid {
    display: grid;
    gap: 6px;
    margin-top: 9px;
  }
  .media-grid.cols-1 { grid-template-columns: 1fr; }
  .media-grid.cols-2 { grid-template-columns: 1fr 1fr; }
  .media-thumb {
    width: 100%;
    max-height: 220px;
    object-fit: cover;
    border-radius: 9px;
    border: 1px solid var(--line);
    display: block;
    background: var(--quote-bg);
  }
  .media-grid.cols-1 .media-thumb { max-height: 240px; }
  .quote-list {
    margin-top: 9px;
    display: flex;
    flex-direction: column;
    gap: 7px;
  }
  .quote-editorial {
    background: var(--quote-bg);
    border-left: 3px solid var(--t-accent, var(--accent));
    border-radius: 0 9px 9px 0;
    padding: 7px 10px 7px 11px;
  }
  .quote-ed-line {
    font-size: 12px;
    color: #2E3747;
    line-height: 1.54;
    word-break: break-word;
    margin-bottom: 3px;
  }
  .quote-ed-flow {
    font-size: 12px;
    color: #2E3747;
    line-height: 1.56;
    word-break: break-word;
    text-wrap: pretty;
  }
  .quote-ed-flow::after {
    content: "";
    display: block;
    clear: both;
  }
  .quote-ed-attr {
    float: right;
    display: inline-flex;
    align-items: center;
    gap: 4px;
    margin: 2px 0 0 10px;
    font-size: 10.2px;
    color: var(--subtle);
    white-space: nowrap;
  }
  .quote-dialogue {
    padding: 2px 0 0;
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .dlg-turn {
    display: flex;
    gap: 7px;
    align-items: flex-start;
  }
  .quote-avatar {
    width: 22px;
    height: 22px;
    border-radius: 50%;
    object-fit: cover;
    flex-shrink: 0;
    background: #DDE4EC;
    margin-top: 1px;
  }
  .quote-avatar-fallback {
    width: 22px;
    height: 22px;
    border-radius: 50%;
    background: #D7E1EC;
    color: var(--t-accent, var(--accent));
    font-size: 10px;
    font-weight: 700;
    display: flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
    margin-top: 1px;
  }
  .dlg-bubble {
    min-width: 0;
    flex: 1;
    background: #F7F8FB;
    border: 1px solid #EAEEF4;
    border-radius: 3px 9px 9px 9px;
    padding: 5px 8px;
    font-size: 11.8px;
    color: #344054;
    line-height: 1.48;
  }
  .dlg-line + .dlg-line { margin-top: 2px; }
  .quote-meta {
    display: flex;
    align-items: center;
    gap: 5px;
    font-size: 10px;
    color: var(--subtle);
    margin-bottom: 1px;
  }
  .quote-author { color: var(--t-accent, var(--accent)); font-weight: 700; }
  .react-badge {
    font-size: 9.5px;
    color: var(--t-accent, var(--accent));
    background: var(--t-soft, var(--accent-soft));
    border-radius: 999px;
    padding: 0 5px;
    font-weight: 600;
  }
  .link-chips {
    display: flex;
    flex-direction: column;
    gap: 5px;
    margin-top: 8px;
  }
  .link-chip {
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 5px 8px;
    background: var(--chip-bg);
    border: 1px solid var(--line);
    border-radius: 8px;
    font-size: 11px;
    color: #2C3E50;
    text-decoration: none;
    word-break: break-word;
  }
  .link-domain {
    font-size: 9.5px;
    font-weight: 700;
    color: var(--t-accent, var(--accent));
    background: #FFFFFF;
    border: 1px solid var(--line);
    border-radius: 5px;
    padding: 1px 5px;
    flex-shrink: 0;
  }
  .link-title { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .digest-card {
    background: var(--card);
    border: 1px solid var(--line);
    border-top: 2.5px solid var(--accent);
    border-radius: 13px;
    padding: 11px 13px 10px;
  }
  .digest-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    margin-bottom: 6px;
  }
  .digest-title {
    font-size: 12.5px;
    font-weight: 800;
    color: var(--accent);
    letter-spacing: 0.03em;
  }
  .digest-count {
    font-size: 10px;
    color: var(--muted);
    background: var(--accent-soft);
    border-radius: 999px;
    padding: 1px 7px;
    font-weight: 700;
  }
  .digest-row {
    display: flex;
    align-items: flex-start;
    gap: 8px;
    padding: 7px 0;
    border-top: 1px dashed var(--line);
  }
  .digest-row:first-of-type { border-top: none; padding-top: 2px; }
  .digest-body { flex: 1; min-width: 0; }
  .digest-meta {
    display: flex;
    align-items: center;
    gap: 5px;
    margin-bottom: 2px;
    flex-wrap: wrap;
  }
  .digest-time {
    font-size: 9.5px;
    font-weight: 700;
    color: var(--t-accent, var(--accent));
    background: var(--t-soft, var(--accent-soft));
    border-radius: 4px;
    padding: 0.5px 5px;
    flex-shrink: 0;
  }
  .digest-item-title {
    font-size: 12.2px;
    font-weight: 700;
    color: var(--ink);
    line-height: 1.35;
  }
  .digest-text {
    font-size: 11.7px;
    color: #384355;
    line-height: 1.5;
    word-break: break-word;
  }
  .digest-thumb {
    width: 52px;
    height: 52px;
    border-radius: 8px;
    object-fit: cover;
    border: 1px solid var(--line);
    flex-shrink: 0;
    background: var(--quote-bg);
  }
  .misc-card {
    background: var(--card);
    border: 1px solid var(--line);
    border-radius: 13px;
    padding: 11px 13px;
  }
  .misc-title {
    font-size: 12px;
    font-weight: 800;
    color: var(--accent);
    margin-bottom: 7px;
    letter-spacing: 0.03em;
  }
  .misc-item {
    display: flex;
    align-items: flex-start;
    gap: 7px;
    font-size: 11.8px;
    color: #364152;
    padding: 6px 0;
    border-top: 1px dashed var(--line);
    word-break: break-word;
    line-height: 1.5;
  }
  .misc-item:first-of-type { border-top: none; padding-top: 2px; }
  .misc-body { flex: 1; min-width: 0; }
  .misc-cat {
    display: inline-block;
    font-size: 9.5px;
    font-weight: 700;
    color: var(--accent);
    background: var(--accent-soft);
    border-radius: 4px;
    padding: 0 5px;
    margin-right: 4px;
    vertical-align: 1px;
  }
  .page-footer {
    text-align: center;
    font-size: 10px;
    color: var(--subtle);
    padding: 4px 0 0;
  }
`

function formatShiftedDateKey(ts: number, tzOffsetMinutes: number): { dateKey: string; md: string } {
  const d = new Date(ts + tzOffsetMinutes * 60_000)
  const y = d.getUTCFullYear()
  const m = String(d.getUTCMonth() + 1).padStart(2, '0')
  const day = String(d.getUTCDate()).padStart(2, '0')
  return { dateKey: `${y}-${m}-${day}`, md: `${m}-${day}` }
}

function getDayPhase(
  ts: number,
  tzOffsetMinutes: number,
  showDatePrefix = false,
): { key: string; label: string } {
  const h = new Date(ts + tzOffsetMinutes * 60_000).getUTCHours()
  let baseKey = 'evening'
  let baseLabel = '傍晚与晚间 · 18:00–23:59'
  if (h < 6) {
    baseKey = 'night'
    baseLabel = '深夜 · 00:00–05:59'
  } else if (h < 12) {
    baseKey = 'morning'
    baseLabel = '上午 · 06:00–11:59'
  } else if (h < 18) {
    baseKey = 'afternoon'
    baseLabel = '午间与午后 · 12:00–17:59'
  }
  if (!showDatePrefix) return { key: baseKey, label: baseLabel }
  const { md } = formatShiftedDateKey(ts, tzOffsetMinutes)
  return { key: `${md}:${baseKey}`, label: `${md} ${baseLabel}` }
}

/**
 * Balanced whole-card pagination: finds the minimum number of pages k via greedy
 * fit, then uses DP to balance page heights evenly without ever splitting a card.
 */
export function planTopicPages(
  cardHeights: number[],
  firstHeaderHeight: number,
  contHeaderHeight: number,
  maxPageHeight: number,
): number[][] {
  const n = cardHeights.length
  if (n === 0) return [[]]
  const limit = Math.max(400, maxPageHeight)
  const heights = cardHeights.map((h) => Math.max(0, h))

  // Step 1: Greedy pass determines minimum required page count k
  const greedy: number[][] = []
  let cur: number[] = []
  let used = firstHeaderHeight
  for (let i = 0; i < n; i += 1) {
    const ch = heights[i]
    if (cur.length > 0 && used + ch > limit) {
      greedy.push(cur)
      cur = [i]
      used = contHeaderHeight + ch
    } else {
      cur.push(i)
      used += ch
    }
  }
  if (cur.length > 0) greedy.push(cur)
  const k = greedy.length
  if (k <= 1 || k > 6) return greedy

  // Prefix sums for O(1) segment height lookup
  const prefix = new Array<number>(n + 1).fill(0)
  for (let i = 0; i < n; i += 1) prefix[i + 1] = prefix[i] + heights[i]
  const pageHeight = (pIdx: number, start: number, end: number) =>
    (pIdx === 0 ? firstHeaderHeight : contHeaderHeight) + (prefix[end] - prefix[start])

  // Step 2: Search partitions of n cards into exactly k non-empty valid pages minimizing spread
  let bestSpread = Number.POSITIVE_INFINITY
  let bestMax = Number.POSITIVE_INFINITY
  let bestSplits: number[] | null = null

  const splits: number[] = []
  const dfs = (pIdx: number, start: number, curMin: number, curMax: number) => {
    const remPages = k - pIdx
    if (remPages === 1) {
      const ph = pageHeight(pIdx, start, n)
      if (ph > limit && n - start > 1) return
      const nextMin = Math.min(curMin, ph)
      const nextMax = Math.max(curMax, ph)
      const spread = nextMax - nextMin
      if (spread < bestSpread || (spread === bestSpread && nextMax < bestMax)) {
        bestSpread = spread
        bestMax = nextMax
        bestSplits = [...splits, n]
      }
      return
    }

    const maxEnd = n - (remPages - 1)
    for (let end = start + 1; end <= maxEnd; end += 1) {
      const ph = pageHeight(pIdx, start, end)
      if (ph > limit && end - start > 1) break
      const nextMin = Math.min(curMin, ph)
      const nextMax = Math.max(curMax, ph)
      if (nextMax - nextMin > bestSpread) continue
      splits.push(end)
      dfs(pIdx + 1, end, nextMin, nextMax)
      splits.pop()
    }
  }

  dfs(0, 0, Number.POSITIVE_INFINITY, 0)
  if (!bestSplits) return greedy

  const result: number[][] = []
  let s = 0
  for (const e of bestSplits as number[]) {
    const pageIndices: number[] = []
    for (let i = s; i < e; i += 1) pageIndices.push(i)
    result.push(pageIndices)
    s = e
  }
  return result
}

function renderAvatar(
  sha256: string | null | undefined,
  label: string,
  mediaMap: MediaDataUriMap,
  cls: string,
  fallbackCls: string,
): string {
  const uri = sha256 ? mediaMap[sha256] : undefined
  if (uri && uri.startsWith('data:image/')) {
    return `<img class="${cls}" src="${escapeHtml(uri)}" alt="" />`
  }
  const initial = [...label][0] ?? '群'
  return `<div class="${fallbackCls}">${escapeHtml(initial)}</div>`
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

const PERSON_PALETTES: Array<{ bg: string; ink: string }> = [
  { bg: '#F2F6FA', ink: '#35526E' }, // slate blue
  { bg: '#F1F7F4', ink: '#355E4A' }, // sage green
  { bg: '#F6F3FA', ink: '#574670' }, // soft lavender
  { bg: '#FAF4F1', ink: '#7D4D38' }, // warm terracotta
  { bg: '#F9F6EE', ink: '#705730' }, // ochre sand
  { bg: '#FAF2F5', ink: '#78445A' }, // dusty rose
  { bg: '#F1F7F8', ink: '#2F5B60' }, // calm teal
  { bg: '#F3F4FA', ink: '#424E78' }, // muted indigo
]

export function getPersonPalette(name: string): { bg: string; ink: string } {
  let hash = 0
  for (const ch of name) {
    hash = (hash * 31 + (ch.codePointAt(0) ?? 0)) >>> 0
  }
  return PERSON_PALETTES[hash % PERSON_PALETTES.length]
}

const FILENAME_SRC =
  '[\\w\\u4e00-\\u9fff-]{1,32}\\.(?:zip|rar|7z|tar|gz|bat|sh|cmd|ps1|py|ts|tsx|js|jsx|cjs|mjs|json|yml|yaml|md|txt|pdf|db|sqlite|exe|apk|png|jpe?g|webp|gif|mp4|mp3|wav)'
const CMD_SRC = '(?<![:/\\w\\u4e00-\\u9fff])\\/[\\w\\u4e00-\\u9fff.-]{2,18}'
const TIME_SRC = '(?<!\\d)\\d{1,2}:\\d{2}(?!\\d)'

/**
 * Safely renders inline entities inside prose:
 * - Distinct per-character pastel pills for speaker names (with '@' BEFORE avatar)
 * - Rounded-square chips for filenames & slash commands
 * - Monospace badges for inline HH:mm timestamps bound to the next short phrase
 * Every plain segment and matched token is HTML-escaped.
 */
export function renderProseWithInlineAvatars(
  text: string,
  vm: ReportViewModel,
  mediaMap: MediaDataUriMap,
): string {
  if (!text) return ''
  const cleaned = text.replace(/\s*\[图id:[0-9a-fA-F]{6,16}\]\s*/g, '')
  if (!cleaned) return ''

  const avatars = vm.speakerAvatars ?? {}
  const candidates = Object.entries(avatars)
    .filter(([name, sha]) => [...name].length >= 2 && sha && mediaMap[sha]?.startsWith('data:image/'))
    .sort((a, b) => b[0].length - a[0].length)
    .slice(0, 24)

  const uriByName = new Map<string, string>()
  for (const [name, sha] of candidates) {
    uriByName.set(name, mediaMap[sha])
  }

  const partsSpec: string[] = []
  if (candidates.length > 0) {
    partsSpec.push(`(?<person>@?(?:${candidates.map(([n]) => escapeRegExp(n)).join('|')}))`)
  }
  partsSpec.push(`(?<file>${FILENAME_SRC})`)
  partsSpec.push(`(?<cmd>${CMD_SRC})`)
  partsSpec.push(`(?<time>${TIME_SRC})`)

  const re = new RegExp(partsSpec.join('|'), 'g')
  const out: string[] = []
  let lastIdx = 0
  let m: RegExpExecArray | null

  const renderPersonPill = (rawMatch: string): string => {
    const hasAt = rawMatch.startsWith('@')
    const name = hasAt ? rawMatch.slice(1) : rawMatch
    const uri = uriByName.get(name)
    if (!uri) return escapeHtml(rawMatch)
    const pal = getPersonPalette(name)
    const atHtml = hasAt ? '<span class="at-sign">@</span>' : ''
    return `<span class="inline-person" style="--p-bg:${pal.bg};--p-ink:${pal.ink};">${atHtml}<img class="inline-ava" src="${escapeHtml(uri)}" alt="" /><span>${escapeHtml(name)}</span></span>`
  }

  while ((m = re.exec(cleaned)) !== null) {
    if (m.index > lastIdx) {
      out.push(escapeHtml(cleaned.slice(lastIdx, m.index)))
    }
    const groups = m.groups ?? {}
    if (groups.person) {
      out.push(renderPersonPill(groups.person))
    } else if (groups.file) {
      out.push(
        `<span class="inline-file"><span class="inline-file-dot"></span><span>${escapeHtml(groups.file)}</span></span>`,
      )
    } else if (groups.cmd) {
      out.push(`<span class="inline-cmd">${escapeHtml(groups.cmd)}</span>`)
    } else if (groups.time) {
      // Bind inline timestamp with immediately following short whitespace + next token/word so it never dangles orphaned at line end
      const after = cleaned.slice(m.index + groups.time.length)
      const wsMatch = /^\s+/.exec(after)
      const nextPerson =
        candidates.length > 0 && wsMatch
          ? new RegExp(`^@?(?:${candidates.map(([n]) => escapeRegExp(n)).join('|')})`).exec(
              after.slice(wsMatch[0].length),
            )
          : null
      if (wsMatch && nextPerson) {
        const pillHtml = renderPersonPill(nextPerson[0])
        out.push(`<span class="time-lead"><span class="inline-time">${escapeHtml(groups.time)}</span>${pillHtml}</span>`)
        re.lastIndex = m.index + groups.time.length + wsMatch[0].length + nextPerson[0].length
      } else {
        out.push(`<span class="inline-time">${escapeHtml(groups.time)}</span>`)
      }
    } else {
      out.push(escapeHtml(m[0]))
    }
    lastIdx = re.lastIndex
  }
  if (lastIdx < cleaned.length) {
    out.push(escapeHtml(cleaned.slice(lastIdx)))
  }
  return out.join('')
}

function renderSparkline(vm: ReportViewModel): string {
  const hourly = vm.stats.hourlyDistribution
  const buckets = hourly.length === 24 ? hourly : new Array<number>(24).fill(0)
  const pad2 = (n: number) => String(n).padStart(2, '0')
  const tzOffsetMs = vm.tzOffsetMinutes * 60_000
  const spanMs = Math.max(0, vm.periodTo - vm.periodFrom)
  const startDate = new Date(vm.periodFrom + tzOffsetMs)
  const endDate = new Date(vm.periodTo + tzOffsetMs)
  const startHour = startDate.getUTCHours()
  const endHour = endDate.getUTCHours()
  const startHm = `${pad2(startHour)}:${pad2(startDate.getUTCMinutes())}`
  const endHm = `${pad2(endHour)}:${pad2(endDate.getUTCMinutes())}`

  let hours: number[]
  let axisLabels: string[]
  let titleText: string
  let markMidnight = false

  if (spanMs > 18 * 3600_000 && spanMs <= 25 * 3600_000 && startHour !== 0) {
    // Rolling ~24h window crossing midnight (e.g. 19:00 -> next day 18:59)
    hours = Array.from({ length: 24 }, (_, i) => (startHour + i) % 24)
    axisLabels = [0, 6, 12, 18].map((off) => `${pad2((startHour + off) % 24)}:00`).concat([endHm])
    titleText = '24h 活跃节奏'
    markMidnight = true
  } else if (spanMs > 0 && spanMs <= 18 * 3600_000) {
    // Short sub-day window
    const count = Math.min(24, Math.max(1, ((endHour - startHour + 24) % 24) + 1))
    hours = Array.from({ length: count }, (_, i) => (startHour + i) % 24)
    if (hours.length === 1) {
      axisLabels = startHm === endHm ? [startHm] : [startHm, endHm]
    } else if (hours.length === 2) {
      axisLabels = [startHm, endHm]
    } else {
      const tickCount = Math.min(5, hours.length)
      const indices = new Set<number>()
      for (let t = 0; t < tickCount; t += 1) {
        indices.add(Math.round((t * (hours.length - 1)) / (tickCount - 1)))
      }
      axisLabels = [...indices]
        .sort((a, b) => a - b)
        .map((idx, pos, arr) =>
          pos === 0 ? startHm : pos === arr.length - 1 ? endHm : `${pad2(hours[idx])}:00`,
        )
    }
    titleText = `时段活跃节奏（${startHm}–${endHm}）`
    markMidnight = true
  } else {
    hours = Array.from({ length: 24 }, (_, i) => i)
    axisLabels = ['00:00', '06:00', '12:00', '18:00', '23:59']
    titleText = spanMs > 25 * 3600_000 ? '各时段活跃分布' : '24h 活跃节奏'
    markMidnight = false
  }

  const max = Math.max(1, ...hours.map((h) => buckets[h] ?? 0))
  let peakHour = hours[0] ?? 0
  for (const h of hours) {
    if ((buckets[h] ?? 0) > (buckets[peakHour] ?? 0)) peakHour = h
  }
  const peakVal = buckets[peakHour] ?? 0
  const bars = hours
    .map((h, idx) => {
      const v = buckets[h] ?? 0
      const pct = v === 0 ? 7 : Math.max(10, Math.round((v / max) * 100))
      const cls = v >= max * 0.75 && v > 0 ? 'spark-bar peak' : 'spark-bar'
      const sep = markMidnight && idx > 0 && h === 0 ? '<div class="spark-midnight-sep" aria-hidden="true"></div>' : ''
      return `${sep}<div class="${cls}" style="height:${pct}%"></div>`
    })
    .join('')
  const peakTag =
    peakVal > 0
      ? `<span class="sparkline-peak">峰值 ${pad2(peakHour)}:00 · ${peakVal} 条</span>`
      : ''
  const axisHtml = axisLabels.map((lbl) => `<span>${escapeHtml(lbl)}</span>`).join('')
  return `
    <div class="sparkline-wrap">
      <div class="sparkline-head"><span>${escapeHtml(titleText)}</span>${peakTag}</div>
      <div class="sparkline-bars">${bars}</div>
      <div class="sparkline-axis">${axisHtml}</div>
    </div>
  `
}

function renderTopSpeakersStrip(vm: ReportViewModel, mediaMap: MediaDataUriMap): string {
  const top = vm.stats.topSpeakers.slice(0, 5)
  if (top.length === 0) return ''
  const maxCount = Math.max(1, ...top.map((s) => s.count))
  const rows = top
    .map((s) => {
      const pct = Math.max(8, Math.round((s.count / maxCount) * 100))
      return `<div class="speaker-row">
        ${renderAvatar(s.avatarSha256, s.name, mediaMap, 'speaker-ava', 'speaker-ava-fallback')}
        <span class="speaker-name">${escapeHtml(s.name)}</span>
        <div class="speaker-track"><div class="speaker-fill" style="width:${pct}%"></div></div>
        <span class="speaker-count">${s.count}</span>
      </div>`
    })
    .join('')
  return `<div class="speakers-strip"><div class="speakers-title">今日活跃群像</div>${rows}</div>`
}

export function renderMastheadHtml(
  vm: ReportViewModel,
  mediaMap: MediaDataUriMap,
  totalPages = 1,
): string {
  const pageBadge = totalPages > 1 ? ` · 第 1/${totalPages} 页` : ''
  const headline = vm.title && vm.title.trim() ? vm.title : vm.guildName
  return `
    <header class="masthead" data-role="masthead">
      <div class="masthead-top">
        ${renderAvatar(vm.guildAvatarSha256, vm.guildName, mediaMap, 'guild-avatar', 'guild-avatar-fallback')}
        <div class="masthead-meta">
          <div class="masthead-guild">${escapeHtml(vm.guildName)}</div>
          <div class="masthead-sub">${escapeHtml(vm.dateLabel)}${pageBadge}</div>
        </div>
        <span class="brand-pill">YTTRIUM</span>
      </div>
      <h1 class="masthead-headline">${escapeHtml(headline)}</h1>
      <p class="overview-deck">${renderProseWithInlineAvatars(vm.overview, vm, mediaMap)}</p>
      <div class="metrics-row">
        <div class="metric-box"><div class="metric-val">${vm.stats.totalMessages}</div><div class="metric-lbl">有效消息</div></div>
        <div class="metric-box"><div class="metric-val">${vm.stats.activeUsers}</div><div class="metric-lbl">活跃群友</div></div>
        <div class="metric-box"><div class="metric-val">${vm.stats.topicCount}</div><div class="metric-lbl">话题数</div></div>
      </div>
      ${renderSparkline(vm)}
      ${renderTopSpeakersStrip(vm, mediaMap)}
    </header>
  `
}

export function renderContinuationHeaderHtml(
  vm: ReportViewModel,
  pageNum: number,
  totalPages: number,
): string {
  return `
    <div class="cont-header" data-role="cont-header">
      <strong>${escapeHtml(vm.guildName)}</strong>
      <span>${escapeHtml(vm.dateLabel)} · 第 ${pageNum}/${totalPages} 页</span>
    </div>
  `
}

function mergeConsecutiveQuoteLines(lines: ReportQuoteLine[]): Array<{
  userId: string
  senderName: string
  avatarSha256: string | null
  timestamp: number
  reactionSum: number
  texts: string[]
}> {
  const merged: Array<{
    userId: string
    senderName: string
    avatarSha256: string | null
    timestamp: number
    reactionSum: number
    texts: string[]
  }> = []

  for (const line of lines) {
    const prev = merged[merged.length - 1]
    if (prev && prev.userId === line.userId && Math.abs(line.timestamp - prev.timestamp) <= 3 * 60_000) {
      prev.texts.push(line.text)
      prev.reactionSum += line.reactionCount
    } else {
      merged.push({
        userId: line.userId,
        senderName: line.senderName,
        avatarSha256: line.avatarSha256,
        timestamp: line.timestamp,
        reactionSum: line.reactionCount,
        texts: [line.text],
      })
    }
  }
  return merged
}

function renderQuoteGroupHtml(
  group: ReportQuoteGroup,
  vm: ReportViewModel,
  mediaMap: MediaDataUriMap,
): string {
  const merged = mergeConsecutiveQuoteLines(group.lines)
  if (merged.length === 0) return ''

  const uniqueUsers = new Set(merged.map((m) => m.userId))
  if (uniqueUsers.size === 1) {
    const sp = merged[0]
    const hm = formatTimeHm(sp.timestamp, vm.tzOffsetMinutes)
    const pal = getPersonPalette(sp.senderName)
    const react = sp.reactionSum > 0 ? `<span class="react-badge">赞 ${sp.reactionSum}</span>` : ''
    const attrHtml = `<span class="quote-ed-attr">${react}${renderAvatar(sp.avatarSha256, sp.senderName, mediaMap, 'inline-ava', 'stack-ava-fb')}<span class="quote-author" style="color:${pal.ink}">${escapeHtml(sp.senderName)}</span><span>${escapeHtml(hm)}</span></span>`
    const headLines = sp.texts
      .slice(0, -1)
      .map((t) => `<div class="quote-ed-line">${renderProseWithInlineAvatars(t, vm, mediaMap)}</div>`)
      .join('')
    const lastText = sp.texts[sp.texts.length - 1]
    // Place floated attribution AFTER text so Chromium anchors it to the bottom-right of the last line (never line 1!)
    return `<div class="quote-editorial">${headLines}<div class="quote-ed-flow"><span>${renderProseWithInlineAvatars(lastText, vm, mediaMap)}</span>${attrHtml}</div></div>`
  }

  // Multi-speaker mini dialogue bubbles with distinct per-character colors
  const userOrder = new Map<string, number>()
  const turns = merged
    .map((sp) => {
      if (!userOrder.has(sp.userId)) userOrder.set(sp.userId, userOrder.size)
      const pal = getPersonPalette(sp.senderName)
      const hm = formatTimeHm(sp.timestamp, vm.tzOffsetMinutes)
      const react = sp.reactionSum > 0 ? `<span class="react-badge">赞 ${sp.reactionSum}</span>` : ''
      const bodyLines = sp.texts
        .map((t) => `<div class="dlg-line">${renderProseWithInlineAvatars(t, vm, mediaMap)}</div>`)
        .join('')
      return `<div class="dlg-turn">
        ${renderAvatar(sp.avatarSha256, sp.senderName, mediaMap, 'quote-avatar', 'quote-avatar-fallback')}
        <div class="dlg-bubble" style="border-left:2.5px solid ${pal.ink}4D;">
          <div class="quote-meta"><span class="quote-author" style="color:${pal.ink}">${escapeHtml(sp.senderName)}</span><span>${escapeHtml(hm)}</span>${react}</div>
          ${bodyLines}
        </div>
      </div>`
    })
    .join('')
  return `<div class="quote-dialogue">${turns}</div>`
}

function renderSummaryBodyHtml(
  topic: ReportTopicModel,
  vm: ReportViewModel,
  mediaMap: MediaDataUriMap,
): string {
  const tier = topic.tier ?? 'standard'
  const rawSummary = topic.summary.trim()

  // Hero: concise summary + structured bullet highlights
  if (tier === 'hero' && topic.highlights && topic.highlights.length > 0) {
    const bullets = topic.highlights
      .map(
        (h) =>
          `<li class="highlight-item"><span class="highlight-dot"></span><span>${renderProseWithInlineAvatars(h, vm, mediaMap)}</span></li>`,
      )
      .join('')
    return `<p class="topic-summary">${renderProseWithInlineAvatars(rawSummary, vm, mediaMap)}</p><ul class="highlight-list">${bullets}</ul>`
  }

  // Standard / compact: detect explicit multi-line HH:mm beats OR auto-split inline multi-timestamp paragraphs
  const timelineRe = /^(\d{1,2}:\d{2})\s+(.+)$/
  let lines = rawSummary
    .split(/\r?\n+/)
    .map((s) => s.trim())
    .filter(Boolean)

  if (lines.length === 1) {
    const inlineSplit = rawSummary
      .split(/(?<=[。！？；])\s*(?=\d{1,2}:\d{2}\s+)/)
      .map((s) => s.trim())
      .filter(Boolean)
    if (inlineSplit.length >= 2) {
      lines = inlineSplit
    }
  }

  const matchedBeats = lines.map((l) => timelineRe.exec(l)).filter((m): m is RegExpExecArray => Boolean(m))
  if (lines.length >= 2 && matchedBeats.length >= 2) {
    const rows = lines
      .map((l) => {
        const m = timelineRe.exec(l)
        if (m) {
          return `<div class="tl-row"><span class="tl-time">${escapeHtml(m[1])}</span><span>${renderProseWithInlineAvatars(m[2], vm, mediaMap)}</span></div>`
        }
        return `<div class="tl-row"><span>${renderProseWithInlineAvatars(l, vm, mediaMap)}</span></div>`
      })
      .join('')
    return `<div class="mini-timeline">${rows}</div>`
  }

  return `<p class="topic-summary">${renderProseWithInlineAvatars(rawSummary, vm, mediaMap)}</p>`
}

function renderAvatarStack(topic: ReportTopicModel, mediaMap: MediaDataUriMap): string {
  const participants = topic.participants ?? []
  if (participants.length === 0) return ''
  const chips = participants
    .slice(0, 5)
    .map((p) => renderAvatar(p.avatarSha256, p.name, mediaMap, 'stack-ava', 'stack-ava-fb'))
    .join('')
  return `<div class="avatar-stack">${chips}</div>`
}

export function renderTopicCardHtml(
  topic: ReportTopicModel,
  vm: ReportViewModel,
  mediaMap: MediaDataUriMap,
  interactive = false,
): string {
  const tier = topic.tier ?? 'standard'
  const category: TopicCategory = topic.category ?? 'other'
  const theme = CATEGORY_THEME[category] ?? CATEGORY_THEME.other
  const styleVar = `--t-accent:${theme.accent};--t-soft:${theme.soft};`

  const startHm = formatTimeHm(topic.startTs, vm.tzOffsetMinutes)
  const endHm = formatTimeHm(topic.endTs, vm.tzOffsetMinutes)
  const spanLabel = startHm === endHm ? startHm : `${startHm}–${endHm}`
  const metaText = `${spanLabel} · ${topic.participantCount}人`
  const heatPill = `<span class="topic-heat-pill">${topic.messageCount} 条</span>`

  const thumbItems = topic.media
    .map((m) => ({ media: m, uri: mediaMap[m.sha256] }))
    .filter((x): x is { media: ReportTopicModel['media'][number]; uri: string } =>
      Boolean(x.uri && x.uri.startsWith('data:image/')),
    )
    .slice(0, 2)

  const renderMediaFigure = (
    item: { media: ReportTopicModel['media'][number]; uri: string },
    imgCls: string,
  ): string => {
    const shortSender = item.media.senderName
      ? item.media.senderName.replace(/[（(][^）)]*[）)]/g, '').trim() || item.media.senderName
      : ''
    const hm = item.media.timestamp ? formatTimeHm(item.media.timestamp, vm.tzOffsetMinutes) : ''
    if (imgCls === 'brief-thumb') {
      const cap = hm ? `<figcaption class="brief-caption">${escapeHtml(shortSender ? `${hm} · ${shortSender}` : hm)}</figcaption>` : ''
      return `<figure class="media-figure"><img class="${imgCls}" src="${escapeHtml(item.uri)}" alt="${escapeHtml(item.media.visionSummary ?? '')}" />${cap}</figure>`
    }
    const creditParts: string[] = []
    if (shortSender) creditParts.push(shortSender)
    if (hm) creditParts.push(hm)
    const creditHtml =
      creditParts.length > 0
        ? `<span class="media-credit">${escapeHtml(creditParts.join(' · '))}</span>`
        : ''
    return `<figure class="media-figure"><img class="${imgCls}" src="${escapeHtml(item.uri)}" alt="${escapeHtml(item.media.visionSummary ?? '')}" />${creditHtml}</figure>`
  }

  const isCompactSplit = (tier === 'compact' || tier === 'brief') && thumbItems.length === 1
  const summaryHtml = renderSummaryBodyHtml(topic, vm, mediaMap)
  const bodyHtml = isCompactSplit
    ? `<div class="brief-split">${summaryHtml}${renderMediaFigure(thumbItems[0], 'brief-thumb')}</div>`
    : `${summaryHtml}${
        thumbItems.length > 0
          ? `<div class="media-grid cols-${thumbItems.length}">${thumbItems
              .map((x) => renderMediaFigure(x, 'media-thumb'))
              .join('')}</div>`
          : ''
      }`

  const visibleQuotes = tier === 'compact' ? topic.quotes.slice(0, 1) : topic.quotes
  const quotesHtml =
    visibleQuotes.length > 0
      ? `<div class="quote-list">${visibleQuotes
          .map((group) => renderQuoteGroupHtml(group, vm, mediaMap))
          .join('')}</div>`
      : ''

  // In static PNG cards, hide generic titleless links (e.g. bare `b23.tv` / `哔哩哔哩`)
  const displayLinks = interactive ? topic.links : topic.links.filter((l) => Boolean(l.title && l.title.trim()))
  const linksHtml =
    displayLinks.length > 0
      ? `<div class="link-chips">${displayLinks
          .map((l) => {
            const safeUrl = sanitizeHttpUrl(l.url)
            if (!safeUrl) return ''
            const label = escapeHtml(l.title || safeUrl)
            const domain = escapeHtml(l.domain)
            if (interactive) {
              return `<div class="link-chip-row">
                <a class="link-chip" href="${escapeHtml(safeUrl)}" target="_blank" rel="noopener noreferrer">
                  <span class="link-domain">${domain}</span>
                  <span class="link-title">${label}</span>
                </a>
                <button class="copy-btn" type="button" data-copy="${escapeHtml(safeUrl)}">复制</button>
              </div>`
            }
            return `<div class="link-chip"><span class="link-domain">${domain}</span><span class="link-title">${label}</span></div>`
          })
          .join('')}</div>`
      : ''

  const eyebrowHtml = `<div class="eyebrow-row">${
    tier === 'hero' ? '<span class="hero-badge">热议焦点</span>' : ''
  }<span class="cat-pill">${escapeHtml(theme.label)}</span></div>`

  const visibleTags = topic.tags.slice(0, interactive ? 6 : 3)
  const tagsHtml =
    visibleTags.length > 0
      ? `<div class="tag-row">${visibleTags.map((tag) => `<span class="mini-tag">#${escapeHtml(tag)}</span>`).join('')}</div>`
      : ''

  const anchorHtml =
    interactive && topic.anchors.length > 0
      ? `<details class="anchor-details"><summary>查看锚点消息（${topic.anchors.length}）</summary><div class="anchor-list">${topic.anchors.map((s) => `#${s}`).join(' · ')}</div></details>`
      : ''

  return `
    <article class="topic-card tier-${tier}" style="${styleVar}">
      ${eyebrowHtml}
      <div class="topic-head">
        <span class="topic-num">${topic.index}</span>
        <h2 class="topic-title">${escapeHtml(topic.title)}</h2>
      </div>
      <div class="topic-meta-bar">
        <div class="meta-left">
          ${renderAvatarStack(topic, mediaMap)}
          <span class="topic-meta-text">${escapeHtml(metaText)}</span>
        </div>
        ${heatPill}
      </div>
      ${bodyHtml}
      ${quotesHtml}
      ${linksHtml}
      ${tagsHtml}
      ${anchorHtml}
    </article>
  `
}

export function renderBriefDigestCardHtml(
  briefTopics: ReportTopicModel[],
  vm: ReportViewModel,
  mediaMap: MediaDataUriMap,
  interactive = false,
): string {
  if (briefTopics.length === 0) return ''
  const rows = briefTopics
    .map((t) => {
      const cat: TopicCategory = t.category ?? 'other'
      const theme = CATEGORY_THEME[cat] ?? CATEGORY_THEME.other
      const styleVar = `--t-accent:${theme.accent};--t-soft:${theme.soft};`
      const hm = formatTimeHm(t.startTs, vm.tzOffsetMinutes)
      const lead = t.participants?.[0]
      const ava = lead
        ? renderAvatar(lead.avatarSha256, lead.name, mediaMap, 'inline-ava', 'stack-ava-fb')
        : ''
      const thumbItem = t.media
        .map((m) => mediaMap[m.sha256])
        .find((u): u is string => Boolean(u && u.startsWith('data:image/')))
      const thumbHtml = thumbItem
        ? `<img class="digest-thumb" src="${escapeHtml(thumbItem)}" alt="" />`
        : ''
      const tags = t.tags.slice(0, interactive ? 4 : 2)
      const tagsHtml =
        tags.length > 0
          ? `<div class="tag-row" style="margin-top:4px;">${tags.map((tg) => `<span class="mini-tag">#${escapeHtml(tg)}</span>`).join('')}</div>`
          : ''
      return `<div class="digest-row" style="${styleVar}">
        <div class="digest-body">
          <div class="digest-meta">
            <span class="digest-time">${escapeHtml(hm)}</span>
            ${ava}
            <span class="digest-item-title">${escapeHtml(t.title)}</span>
          </div>
          <div class="digest-text">${renderProseWithInlineAvatars(t.summary, vm, mediaMap)}</div>
          ${tagsHtml}
        </div>
        ${thumbHtml}
      </div>`
    })
    .join('')
  return `<section class="digest-card">
    <div class="digest-header">
      <span class="digest-title">今日插曲速览</span>
      <span class="digest-count">${briefTopics.length} 则</span>
    </div>
    ${rows}
  </section>`
}

export function renderMiscCardHtml(vm: ReportViewModel, mediaMap: MediaDataUriMap = {}): string {
  if (vm.misc.length === 0) return ''
  const items = vm.misc
    .map((m) => {
      const safeUrl = sanitizeHttpUrl(m.url)
      const ava = m.senderName
        ? renderAvatar(m.avatarSha256, m.senderName, mediaMap, 'quote-avatar', 'quote-avatar-fallback')
        : ''
      const cat = m.category ? `<span class="misc-cat">${escapeHtml(m.category)}</span>` : ''
      const who = m.senderName ? `<strong>${escapeHtml(m.senderName)}：</strong>` : ''
      const bodyText = safeUrl
        ? `<a href="${escapeHtml(safeUrl)}" target="_blank" rel="noopener noreferrer" style="color:var(--accent);text-decoration:none;">${escapeHtml(m.text)}</a>`
        : renderProseWithInlineAvatars(m.text, vm, mediaMap)
      return `<div class="misc-item">${ava}<div class="misc-body">${cat}${who}${bodyText}</div></div>`
    })
    .join('')
  return `
    <section class="misc-card">
      <div class="misc-title">其他拾遗</div>
      ${items}
    </section>
  `
}

export function renderCardSlotsHtml(
  vm: ReportViewModel,
  mediaMap: MediaDataUriMap,
  interactive = false,
): string[] {
  const slots: string[] = []
  const rawMain = vm.topics.filter((t) => t.tier !== 'brief')
  const mainTopics = rawMain.length > 0 ? rawMain : vm.topics
  const briefTopics = rawMain.length > 0 ? vm.topics.filter((t) => t.tier === 'brief') : []

  const isCrossDay =
    vm.periodTo > vm.periodFrom &&
    formatShiftedDateKey(vm.periodFrom, vm.tzOffsetMinutes).dateKey !==
      formatShiftedDateKey(vm.periodTo, vm.tzOffsetMinutes).dateKey

  let lastPhase = ''
  mainTopics.forEach((topic, idx) => {
    const phase = getDayPhase(topic.startTs, vm.tzOffsetMinutes, isCrossDay)
    const divider =
      phase.key !== lastPhase && mainTopics.length >= 3
        ? `<div class="phase-divider">${escapeHtml(phase.label)}</div>`
        : ''
    lastPhase = phase.key
    const renumbered: ReportTopicModel = { ...topic, index: idx + 1 }
    slots.push(
      `<div class="card-slot" data-role="card">${divider}${renderTopicCardHtml(renumbered, vm, mediaMap, interactive)}</div>`,
    )
  })
  if (briefTopics.length > 0) {
    slots.push(
      `<div class="card-slot" data-role="card">${renderBriefDigestCardHtml(briefTopics, vm, mediaMap, interactive)}</div>`,
    )
  }
  if (vm.misc.length > 0) {
    slots.push(`<div class="card-slot" data-role="card">${renderMiscCardHtml(vm, mediaMap)}</div>`)
  }
  return slots
}

export function renderFooterHtml(vm: ReportViewModel, pageNum: number, totalPages: number): string {
  const pageTag = totalPages > 1 ? ` · 第 ${pageNum}/${totalPages} 页` : ''
  return `<footer class="page-footer">Yttrium × Iridium · ${escapeHtml(vm.dateLabel)}${pageTag}</footer>`
}

export function buildMeasureDocumentHtml(
  vm: ReportViewModel,
  mediaMap: MediaDataUriMap,
  viewportWidth = 420,
): string {
  const slots = renderCardSlotsHtml(vm, mediaMap, false)
  const widthCss = `.page-canvas{width:${Math.max(320, Math.min(720, Math.trunc(viewportWidth)))}px;}`
  return `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8"><style>${EDITORIAL_BASE_CSS}${widthCss}</style></head><body><div class="page-canvas" id="root">${renderMastheadHtml(vm, mediaMap, 2)}${renderContinuationHeaderHtml(vm, 2, 2)}${slots.join('')}${renderFooterHtml(vm, 1, 1)}</div></body></html>`
}

export function buildPageHtml(
  vm: ReportViewModel,
  mediaMap: MediaDataUriMap,
  cardIndices: number[],
  pageNum: number,
  totalPages: number,
  viewportWidth = 420,
): string {
  const allSlots = renderCardSlotsHtml(vm, mediaMap, false)
  const header =
    pageNum === 1
      ? renderMastheadHtml(vm, mediaMap, totalPages)
      : renderContinuationHeaderHtml(vm, pageNum, totalPages)
  const selected = cardIndices.map((idx) => allSlots[idx] ?? '').join('')
  const widthCss = `.page-canvas{width:${Math.max(320, Math.min(720, Math.trunc(viewportWidth)))}px;}`
  return `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8"><style>${EDITORIAL_BASE_CSS}${widthCss}</style></head><body><div class="page-canvas">${header}${selected}${renderFooterHtml(vm, pageNum, totalPages)}</div></body></html>`
}

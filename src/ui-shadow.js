import {
  formatByteSize,
  formatDurationLabel,
  sliceGroupWindow,
  DEFAULT_GROUP_PAGE_SIZE,
} from "./dedupe-engine.js";
import {
  isPathProtected,
  extractItemFolderPath,
  normalizeFolderPath,
  normalizeProtectedFolderPrefix,
  validateFolderMergeTargets,
  buildBatchExactBPlan,
} from "./dedupe-folders.js";
import { DHASH_PRESET_THRESHOLDS, DHASH_MAX_THRESHOLD } from "./dedupe-dhash.js";
import { KEEP_ONE_RULES } from "./selection.js";

const SHADOW_STYLES = `
:host {
  all: initial;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  color: #e6edf3;
}
* {
  box-sizing: border-box;
}
.ppd-launcher {
  position: fixed;
  right: 20px;
  bottom: 84px;
  z-index: 2147483640;
  background: #1f6feb;
  color: #ffffff;
  border: 1px solid #388bfd;
  border-radius: 999px;
  padding: 10px 16px;
  font-size: 13px;
  font-weight: 600;
  cursor: pointer;
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.45);
  transition: background 0.15s ease, transform 0.15s ease;
}
.ppd-launcher:hover {
  background: #388bfd;
  transform: translateY(-1px);
}
.ppd-backdrop {
  position: fixed;
  inset: 0;
  z-index: 2147483645;
  background: rgba(5, 8, 14, 0.76);
  display: none;
  align-items: center;
  justify-content: center;
  padding: 14px;
}
.ppd-backdrop.open {
  display: flex;
}
.ppd-modal {
  width: 1040px;
  max-width: 96vw;
  max-height: 92vh;
  overflow: hidden;
  background: #0d1117;
  color: #e6edf3;
  border: 1px solid #30363d;
  border-radius: 12px;
  box-shadow: 0 20px 50px rgba(0, 0, 0, 0.65);
  display: flex;
  flex-direction: column;
  position: relative;
}
.ppd-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 12px 16px;
  border-bottom: 1px solid #21262d;
  background: #161b22;
  flex-shrink: 0;
}
.ppd-title-wrap {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.ppd-title {
  margin: 0;
  font-size: 15px;
  font-weight: 700;
}
.ppd-badge {
  background: #21262d;
  color: #8b949e;
  border: 1px solid #30363d;
  border-radius: 999px;
  padding: 2px 9px;
  font-size: 11px;
  font-weight: 600;
}
.ppd-badge-recoverable {
  background: rgba(46, 160, 67, 0.16);
  color: #56d364;
  border-color: rgba(46, 160, 67, 0.45);
}
.ppd-close {
  background: transparent;
  color: #8b949e;
  border: 1px solid #30363d;
  border-radius: 6px;
  width: 28px;
  height: 28px;
  cursor: pointer;
  font-size: 14px;
}
.ppd-close:hover {
  color: #ffffff;
  border-color: #8b949e;
}
.ppd-body {
  padding: 14px 16px;
  display: flex;
  flex-direction: column;
  gap: 12px;
  overflow-y: auto;
  flex: 1;
}
.ppd-card {
  background: #161b22;
  border: 1px solid #30363d;
  border-radius: 8px;
  padding: 11px 13px;
  display: flex;
  flex-direction: column;
  gap: 9px;
}
.ppd-card-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.ppd-card-title {
  margin: 0;
  font-size: 12px;
  font-weight: 700;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  color: #8b949e;
}
.ppd-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}
.ppd-field {
  display: flex;
  flex-direction: column;
  gap: 3px;
  flex: 1;
  min-width: 125px;
}
.ppd-label {
  font-size: 11px;
  color: #8b949e;
}
.ppd-input,
.ppd-select {
  background: #0d1117;
  color: #e6edf3;
  border: 1px solid #30363d;
  border-radius: 6px;
  padding: 6px 9px;
  font-size: 12px;
}
.ppd-input:disabled,
.ppd-select:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}
.ppd-btn {
  background: #21262d;
  color: #e6edf3;
  border: 1px solid #30363d;
  border-radius: 6px;
  padding: 6px 11px;
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
  white-space: nowrap;
}
.ppd-btn:hover:not(:disabled) {
  background: #30363d;
}
.ppd-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}
.ppd-btn-primary {
  background: #238636;
  border-color: #2ea043;
  color: #ffffff;
}
.ppd-btn-primary:hover:not(:disabled) {
  background: #2ea043;
}
.ppd-btn-info {
  background: #1f6feb;
  border-color: #388bfd;
  color: #ffffff;
}
.ppd-btn-info:hover:not(:disabled) {
  background: #388bfd;
}
.ppd-btn-danger {
  background: #da3633;
  border-color: #f85149;
  color: #ffffff;
}
.ppd-btn-danger:hover:not(:disabled) {
  background: #f85149;
}
.ppd-btn-warn {
  background: #9e6a03;
  border-color: #d29922;
  color: #ffffff;
}
.ppd-btn-warn:hover:not(:disabled) {
  background: #bb8009;
}
.ppd-auth-banner {
  display: none;
  background: rgba(187, 128, 9, 0.16);
  border: 1px solid #d29922;
  border-radius: 8px;
  padding: 10px 12px;
  gap: 8px;
  flex-direction: column;
}
.ppd-auth-banner.visible {
  display: flex;
}
.ppd-auth-text {
  font-size: 12px;
  color: #f2cc60;
  line-height: 1.45;
}
.ppd-stats {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 8px;
}
.ppd-stat {
  background: #0d1117;
  border: 1px solid #21262d;
  border-radius: 6px;
  padding: 7px 9px;
}
.ppd-stat-label {
  font-size: 11px;
  color: #8b949e;
}
.ppd-stat-val {
  font-size: 15px;
  font-weight: 700;
  margin-top: 2px;
}
.ppd-status-line {
  font-size: 12px;
  color: #c9d1d9;
  min-height: 17px;
}
.ppd-hidden-input {
  display: none;
}
.ppd-tabs {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.ppd-tab {
  background: #0d1117;
  color: #8b949e;
  border: 1px solid #30363d;
  border-radius: 999px;
  padding: 5px 11px;
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
}
.ppd-tab.active {
  background: #1f6feb;
  border-color: #388bfd;
  color: #ffffff;
}
.ppd-groups-list {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.ppd-group-card {
  background: #0d1117;
  border: 1px solid #30363d;
  border-radius: 8px;
  overflow: hidden;
}
.ppd-group-card.locked-error {
  border-color: #f85149;
  box-shadow: 0 0 0 1px rgba(248, 81, 73, 0.45);
}
.ppd-group-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
  padding: 8px 11px;
  background: #161b22;
  border-bottom: 1px solid #21262d;
}
.ppd-group-header-right {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.ppd-group-title {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 12px;
  font-weight: 600;
}
.ppd-tier-badge {
  border-radius: 4px;
  padding: 2px 6px;
  font-size: 10px;
  font-weight: 700;
  text-transform: uppercase;
}
.ppd-tier-exact {
  background: rgba(46, 160, 67, 0.2);
  color: #56d364;
  border: 1px solid rgba(46, 160, 67, 0.45);
}
.ppd-tier-visual {
  background: rgba(163, 113, 247, 0.2);
  color: #d2a8ff;
  border: 1px solid rgba(163, 113, 247, 0.45);
}
.ppd-tier-duration {
  background: rgba(56, 139, 253, 0.2);
  color: #79c0ff;
  border: 1px solid rgba(56, 139, 253, 0.45);
}
.ppd-tier-name {
  background: rgba(210, 153, 34, 0.2);
  color: #e3b341;
  border: 1px solid rgba(210, 153, 34, 0.45);
}
.ppd-tier-folders {
  background: rgba(57, 197, 207, 0.2);
  color: #56d4dd;
  border: 1px solid rgba(57, 197, 207, 0.45);
}
.ppd-protected-badge {
  display: inline-block;
  background: rgba(46, 160, 67, 0.2);
  color: #56d364;
  border: 1px solid rgba(46, 160, 67, 0.55);
  border-radius: 4px;
  padding: 1px 6px;
  font-size: 10px;
  font-weight: 700;
  letter-spacing: 0.03em;
  text-transform: uppercase;
  flex-shrink: 0;
}
.ppd-protected-panel {
  background: #0d1117;
  border: 1px solid #21262d;
  border-radius: 6px;
  padding: 9px 11px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.ppd-protected-panel.collapsed {
  display: none;
}
.ppd-dismissed-panel {
  background: #0d1117;
  border: 1px solid #21262d;
  border-radius: 6px;
  padding: 9px 11px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.ppd-dismissed-panel.collapsed {
  display: none;
}
.ppd-dismissed-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}
.ppd-dismissed-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
  max-height: 220px;
  overflow-y: auto;
}
.ppd-dismissed-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  background: #161b22;
  border: 1px solid #21262d;
  border-radius: 6px;
  padding: 6px 9px;
}
.ppd-dismissed-info {
  display: flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
  flex: 1;
  flex-wrap: wrap;
}
.ppd-dismissed-label {
  font-size: 12px;
  color: #e6edf3;
  word-break: break-word;
}
.ppd-dismissed-date {
  font-size: 11px;
  color: #8b949e;
  white-space: nowrap;
}
.ppd-protected-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.ppd-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  background: rgba(46, 160, 67, 0.14);
  color: #7ee787;
  border: 1px solid rgba(46, 160, 67, 0.45);
  border-radius: 999px;
  padding: 3px 9px;
  font-size: 11px;
  font-weight: 600;
}
.ppd-chip-remove {
  background: transparent;
  border: none;
  color: #7ee787;
  cursor: pointer;
  font-size: 13px;
  line-height: 1;
  padding: 0 2px;
}
.ppd-chip-remove:hover {
  color: #ff7b72;
}
.ppd-item-name-line {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}
.ppd-item-row.protected-row {
  background: rgba(46, 160, 67, 0.05);
}
.ppd-folder-card-body {
  padding: 10px 11px;
  display: flex;
  flex-direction: column;
  gap: 9px;
}
.ppd-folder-pair {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 8px;
}
.ppd-folder-box {
  background: #161b22;
  border: 1px solid #21262d;
  border-radius: 6px;
  padding: 8px 10px;
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
}
.ppd-folder-path {
  font-size: 12px;
  font-weight: 600;
  color: #e6edf3;
  word-break: break-all;
}
.ppd-folder-samples {
  font-size: 11px;
  color: #8b949e;
  line-height: 1.45;
}
.ppd-pagination {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  background: #161b22;
  border: 1px solid #30363d;
  border-radius: 6px;
  padding: 7px 11px;
}
.ppd-page-info {
  font-size: 12px;
  color: #8b949e;
}
.ppd-dhash-bar {
  background: #0d1117;
  border: 1px solid #21262d;
  border-radius: 6px;
  padding: 9px 11px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.ppd-progress-track {
  width: 100%;
  height: 7px;
  background: #21262d;
  border-radius: 999px;
  overflow: hidden;
}
.ppd-progress-fill {
  height: 100%;
  width: 0%;
  background: linear-gradient(90deg, #8957e5, #388bfd);
  transition: width 0.15s ease;
}
.ppd-slider-field {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 185px;
}
.ppd-slider {
  width: 100%;
  accent-color: #a371f7;
  cursor: pointer;
}
.ppd-check-label {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: #c9d1d9;
  cursor: pointer;
  user-select: none;
}
.ppd-lock-badge {
  background: rgba(248, 81, 73, 0.2);
  color: #ff7b72;
  border: 1px solid #f85149;
  border-radius: 4px;
  padding: 2px 6px;
  font-size: 10px;
  font-weight: 700;
}
.ppd-group-meta {
  font-size: 11px;
  color: #8b949e;
}
.ppd-item-row {
  display: grid;
  grid-template-columns: 24px 56px minmax(0, 1fr) auto;
  align-items: center;
  gap: 10px;
  padding: 8px 11px;
  border-bottom: 1px solid #21262d;
}
.ppd-item-row:last-child {
  border-bottom: none;
}
.ppd-item-row.selected {
  background: rgba(248, 81, 73, 0.08);
}
.ppd-thumb {
  width: 56px;
  height: 36px;
  border-radius: 4px;
  object-fit: cover;
  background: #161b22;
  border: 1px solid #30363d;
  cursor: pointer;
}
.ppd-thumb:hover {
  border-color: #58a6ff;
}
.ppd-thumb-placeholder {
  width: 56px;
  height: 36px;
  border-radius: 4px;
  background: #161b22;
  border: 1px solid #21262d;
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 10px;
  color: #6e7681;
  cursor: pointer;
}
.ppd-thumb-placeholder:hover {
  border-color: #58a6ff;
  color: #e6edf3;
}
.ppd-item-actions {
  display: flex;
  align-items: center;
  gap: 8px;
}
.ppd-btn-sm {
  padding: 4px 8px;
  font-size: 11px;
}
.ppd-item-main {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.ppd-item-name {
  font-size: 12px;
  font-weight: 600;
  color: #e6edf3;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.ppd-item-path {
  font-size: 11px;
  color: #8b949e;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.ppd-item-meta {
  font-size: 11px;
  color: #8b949e;
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}
.ppd-item-link {
  color: #58a6ff;
  font-size: 11px;
  text-decoration: none;
  font-weight: 600;
  white-space: nowrap;
}
.ppd-item-link:hover {
  text-decoration: underline;
}
.ppd-empty {
  text-align: center;
  padding: 20px 12px;
  color: #8b949e;
  font-size: 12px;
}
.ppd-confirm-overlay {
  position: absolute;
  inset: 0;
  background: rgba(5, 8, 14, 0.8);
  display: none;
  align-items: center;
  justify-content: center;
  padding: 16px;
  z-index: 20;
}
.ppd-confirm-overlay.open {
  display: flex;
}
.ppd-confirm-dialog {
  width: 540px;
  max-width: 100%;
  max-height: 88vh;
  overflow-y: auto;
  background: #161b22;
  border: 1px solid #30363d;
  border-radius: 10px;
  padding: 16px;
  display: flex;
  flex-direction: column;
  gap: 12px;
  box-shadow: 0 18px 40px rgba(0, 0, 0, 0.7);
}
.ppd-confirm-preview {
  display: none;
  flex-direction: column;
  gap: 8px;
  background: #0d1117;
  border: 1px solid #21262d;
  border-radius: 6px;
  padding: 10px;
  font-size: 12px;
}
.ppd-confirm-preview.visible {
  display: flex;
}
.ppd-confirm-paths {
  display: flex;
  flex-direction: column;
  gap: 4px;
  color: #e6edf3;
  word-break: break-all;
}
.ppd-confirm-counts {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.ppd-confirm-file-section {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.ppd-confirm-file-list {
  max-height: 110px;
  overflow-y: auto;
  background: #161b22;
  border: 1px solid #21262d;
  border-radius: 5px;
  padding: 6px 8px;
  display: flex;
  flex-direction: column;
  gap: 2px;
  font-size: 11px;
  color: #c9d1d9;
}
.ppd-folder-sensitivity-bar {
  background: #0d1117;
  border: 1px solid #21262d;
  border-radius: 6px;
  padding: 8px 11px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}
.ppd-folder-sensitivity-bar.collapsed {
  display: none;
}
.ppd-confirm-title {
  margin: 0;
  font-size: 15px;
  font-weight: 700;
}
.ppd-confirm-summary {
  font-size: 13px;
  color: #c9d1d9;
  line-height: 1.5;
}
.ppd-confirm-note {
  display: none;
  background: rgba(210, 153, 34, 0.14);
  border: 1px solid #d29922;
  border-radius: 6px;
  padding: 8px 10px;
  font-size: 12px;
  color: #f2cc60;
  line-height: 1.45;
}
.ppd-confirm-note.visible {
  display: block;
}
.ppd-lock-alert {
  display: none;
  background: rgba(248, 81, 73, 0.14);
  border: 1px solid #f85149;
  border-radius: 6px;
  padding: 10px;
  font-size: 12px;
  color: #ff7b72;
  line-height: 1.45;
}
.ppd-lock-alert.visible {
  display: block;
}
.ppd-scan-body.collapsed {
  display: none;
}
.ppd-preview-overlay {
  position: absolute;
  inset: 0;
  background: rgba(5, 8, 14, 0.84);
  display: none;
  align-items: center;
  justify-content: center;
  padding: 16px;
  z-index: 25;
}
.ppd-preview-overlay.open {
  display: flex;
}
.ppd-preview-dialog {
  width: 760px;
  max-width: 100%;
  max-height: 88vh;
  overflow-y: auto;
  background: #161b22;
  border: 1px solid #30363d;
  border-radius: 10px;
  padding: 14px 16px;
  display: flex;
  flex-direction: column;
  gap: 10px;
  box-shadow: 0 20px 48px rgba(0, 0, 0, 0.75);
}
.ppd-preview-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}
.ppd-preview-title {
  margin: 0;
  font-size: 14px;
  font-weight: 700;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.ppd-preview-stage {
  background: #010409;
  border: 1px solid #21262d;
  border-radius: 8px;
  min-height: 200px;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  overflow: hidden;
  padding: 8px;
  gap: 8px;
}
.ppd-preview-video {
  width: 100%;
  max-height: 380px;
  background: #000000;
  border-radius: 6px;
  display: none;
}
.ppd-preview-video.visible {
  display: block;
}
.ppd-preview-img {
  max-width: 100%;
  max-height: 260px;
  border-radius: 6px;
  object-fit: contain;
  display: none;
}
.ppd-preview-img.visible {
  display: block;
}
.ppd-preview-note {
  font-size: 12px;
  color: #8b949e;
  text-align: center;
}
.ppd-preview-meta {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 6px 12px;
  background: #0d1117;
  border: 1px solid #21262d;
  border-radius: 6px;
  padding: 10px;
  font-size: 12px;
}
.ppd-preview-meta-row {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}
.ppd-preview-meta-row.full {
  grid-column: 1 / -1;
}
.ppd-preview-meta-val {
  color: #e6edf3;
  word-break: break-all;
}
.ppd-preview-retry {
  display: none;
}
.ppd-preview-retry.visible {
  display: inline-block;
}
.ppd-empty-overlay {
  position: absolute;
  inset: 0;
  background: rgba(5, 8, 14, 0.8);
  display: none;
  align-items: center;
  justify-content: center;
  padding: 16px;
  z-index: 18;
}
.ppd-empty-overlay.open {
  display: flex;
}
.ppd-empty-dialog {
  width: 720px;
  max-width: 100%;
  max-height: 86vh;
  background: #161b22;
  border: 1px solid #30363d;
  border-radius: 10px;
  padding: 16px;
  display: flex;
  flex-direction: column;
  gap: 10px;
  box-shadow: 0 18px 40px rgba(0, 0, 0, 0.7);
}
.ppd-empty-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}
.ppd-empty-progress {
  font-size: 12px;
  color: #8b949e;
  background: #0d1117;
  border: 1px solid #21262d;
  border-radius: 6px;
  padding: 8px 10px;
}
.ppd-empty-list {
  flex: 1 1 auto;
  min-height: 160px;
  max-height: 46vh;
  overflow-y: auto;
  background: #0d1117;
  border: 1px solid #21262d;
  border-radius: 6px;
}
.ppd-empty-row {
  display: grid;
  grid-template-columns: 22px minmax(0, 1fr) auto;
  align-items: center;
  gap: 8px;
  padding: 8px 10px;
  border-bottom: 1px solid #21262d;
}
.ppd-empty-row:last-child {
  border-bottom: none;
}
.ppd-empty-row.selected {
  background: rgba(248, 81, 73, 0.08);
}
.ppd-empty-row-main {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.ppd-empty-path {
  font-size: 12px;
  font-weight: 600;
  color: #e6edf3;
  word-break: break-all;
}
.ppd-empty-meta {
  font-size: 11px;
  color: #8b949e;
}
@media (max-width: 720px) {
  .ppd-launcher {
    right: 12px;
    bottom: 72px;
    padding: 8px 13px;
    font-size: 12px;
  }
  .ppd-backdrop {
    padding: 6px;
    align-items: flex-end;
  }
  .ppd-modal {
    width: 100vw;
    max-width: 100vw;
    max-height: 95vh;
    border-radius: 10px;
  }
  .ppd-header {
    padding: 10px 12px;
    align-items: flex-start;
    gap: 8px;
  }
  .ppd-body {
    padding: 10px 12px;
    gap: 10px;
  }
  .ppd-card {
    padding: 9px 10px;
  }
  .ppd-card-header {
    flex-direction: column;
    align-items: stretch;
  }
  .ppd-stats {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
  .ppd-field {
    min-width: calc(50% - 4px);
  }
  .ppd-tabs {
    flex-wrap: nowrap;
    overflow-x: auto;
    padding-bottom: 3px;
  }
  .ppd-tab {
    flex-shrink: 0;
  }
  .ppd-item-row {
    grid-template-columns: 22px 48px minmax(0, 1fr);
    gap: 8px;
    padding: 8px 9px;
  }
  .ppd-thumb,
  .ppd-thumb-placeholder {
    width: 48px;
    height: 32px;
  }
  .ppd-item-actions {
    grid-column: 1 / -1;
    justify-content: flex-start;
    flex-wrap: wrap;
  }
  .ppd-folder-pair {
    grid-template-columns: 1fr;
  }
  .ppd-pagination {
    flex-wrap: wrap;
    justify-content: center;
  }
  .ppd-preview-overlay,
  .ppd-confirm-overlay {
    padding: 8px;
  }
  .ppd-preview-dialog {
    width: 100%;
    max-height: 92vh;
    padding: 11px 12px;
  }
  .ppd-preview-meta {
    grid-template-columns: 1fr;
  }
}
`;

function createEl(doc, tag, attrs = {}, children = []) {
  const node = doc.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === "className") {
      node.className = v;
    } else if (k === "textContent") {
      node.textContent = v;
    } else if (k === "disabled") {
      node.disabled = Boolean(v);
    } else if (k === "checked") {
      node.checked = Boolean(v);
    } else if (k === "value") {
      node.value = v;
    } else if (k.startsWith("on") && typeof v === "function") {
      node.addEventListener(k.slice(2).toLowerCase(), v);
    } else if (v !== undefined && v !== null) {
      node.setAttribute(k, String(v));
    }
  }
  for (const child of children) {
    if (child !== null && child !== undefined) {
      node.appendChild(typeof child === "string" ? doc.createTextNode(child) : child);
    }
  }
  return node;
}

function buildOpenFolderHref(origin, parentId) {
  const safeOrigin = typeof origin === "string" && origin.startsWith("https://") ? origin : "";
  if (!safeOrigin) return "#";
  return parentId
    ? `${safeOrigin}/drive/all/${encodeURIComponent(parentId)}`
    : `${safeOrigin}/drive/all`;
}

function formatShortDate(iso) {
  if (!iso || typeof iso !== "string") return "--";
  return iso.length >= 10 ? iso.slice(0, 10) : iso;
}

export function createShadowUI({
  doc = document,
  appOrigin = "",
  initialFolderId = "",
  onStartScan = () => {},
  onPause = () => {},
  onResume = () => {},
  onCancel = () => {},
  onAuthRetry = () => {},
  onExportJson = () => {},
  onImportJson = () => {},
  onClearCache = () => {},
  onFilterChange = () => {},
  onToggleItem = () => {},
  onAutoSelect = () => {},
  onSelectByFolder = () => {},
  onInvertSelection = () => {},
  onClearSelection = () => {},
  onRequestQuarantine = () => {},
  onRequestTrash = () => {},
  onUndoMove = () => {},
  onDownloadReceipt = () => {},
  onPauseAction = () => {},
  onResumeAction = () => {},
  onCancelAction = () => {},
  onStartHashing = () => {},
  onPauseHashing = () => {},
  onResumeHashing = () => {},
  onCancelHashing = () => {},
  onPreviewItem = () => {},
  onClosePreview = () => {},
  onRetryPreview = () => {},
  onAddProtectedFolder = () => {},
  onRemoveProtectedFolder = () => {},
  onDismissGroup = () => {},
  onRestoreDismissedGroup = () => {},
  onRestoreAllDismissed = () => {},
  onSelectFolderOverlap = () => {},
  onRequestTrashFolder = () => {},
  onRequestMergeFolders = () => {},
  onRequestBatchExactB = () => {},
  onAutoDownloadReceiptChange = () => {},
  onStartEmptyFoldersScan = () => {},
  onPauseEmptyFoldersScan = () => {},
  onResumeEmptyFoldersScan = () => {},
  onCancelEmptyFoldersScan = () => {},
  onProtectEmptyFolder = () => {},
  onRequestTrashEmptyFolders = () => {},
  onCloseEmptyFolders = () => {},
  onPageChange = () => {},
} = {}) {
  const host = doc.createElement("div");
  host.id = "ppd-v2-host";
  const shadow = host.attachShadow({ mode: "open" });

  const styleEl = doc.createElement("style");
  styleEl.textContent = SHADOW_STYLES;
  shadow.appendChild(styleEl);

  const cachedBadge = createEl(doc, "span", {
    className: "ppd-badge",
    textContent: "Cached: 0 files",
  });
  const recoverableBadge = createEl(doc, "span", {
    className: "ppd-badge ppd-badge-recoverable",
    textContent: "Recoverable: 0 B",
  });
  const selectedBadge = createEl(doc, "span", {
    className: "ppd-badge",
    textContent: "Selected: 0 (0 B)",
  });

  const authText = createEl(doc, "div", { className: "ppd-auth-text", textContent: "" });
  const authRetryBtn = createEl(doc, "button", {
    className: "ppd-btn ppd-btn-warn",
    type: "button",
    textContent: "Refresh PikPak session / retry",
    onClick: () => onAuthRetry(),
  });
  const authBanner = createEl(doc, "div", { className: "ppd-auth-banner" }, [
    authText,
    createEl(doc, "div", { className: "ppd-row" }, [authRetryBtn]),
  ]);

  // === Scan & Cache Controls (M1 preserved) ===
  const scopeSelect = createEl(doc, "select", { className: "ppd-select" }, [
    createEl(doc, "option", { value: "full", textContent: "Full Drive (replaces cache)" }),
    createEl(doc, "option", { value: "current", textContent: "Current Folder (upsert)" }),
    createEl(doc, "option", { value: "selected", textContent: "Selected Folder (upsert)" }),
  ]);

  const folderIdInput = createEl(doc, "input", {
    className: "ppd-input",
    type: "text",
    placeholder: "Folder ID (blank = root)",
    value: initialFolderId,
    disabled: true,
  });

  const concurrencySelect = createEl(doc, "select", { className: "ppd-select" }, [
    createEl(doc, "option", { value: "2", textContent: "2 workers" }),
    createEl(doc, "option", { value: "3", textContent: "3 workers (default)" }),
    createEl(doc, "option", { value: "4", textContent: "4 workers" }),
  ]);
  concurrencySelect.value = "3";

  const delayInput = createEl(doc, "input", {
    className: "ppd-input",
    type: "number",
    min: "0",
    max: "5000",
    step: "50",
    value: "200",
  });

  function syncFolderInputState() {
    const scope = scopeSelect.value;
    if (scope === "full") {
      folderIdInput.disabled = true;
      folderIdInput.placeholder = "Full Drive (parent_id = '')";
    } else if (scope === "current") {
      folderIdInput.disabled = false;
      folderIdInput.placeholder = "Auto-detected or paste Folder ID";
    } else {
      folderIdInput.disabled = false;
      folderIdInput.placeholder = "Enter target Folder ID";
    }
  }
  scopeSelect.addEventListener("change", syncFolderInputState);
  syncFolderInputState();

  const startBtn = createEl(doc, "button", {
    className: "ppd-btn ppd-btn-primary",
    type: "button",
    textContent: "Start Scan",
    onClick: () => {
      onStartScan({
        scope: scopeSelect.value,
        folderId: folderIdInput.value.trim(),
        concurrency: Number(concurrencySelect.value),
        delayMs: Math.max(0, Number(delayInput.value) || 0),
      });
    },
  });
  const pauseBtn = createEl(doc, "button", {
    className: "ppd-btn",
    type: "button",
    textContent: "Pause",
    disabled: true,
    onClick: () => onPause(),
  });
  const resumeBtn = createEl(doc, "button", {
    className: "ppd-btn",
    type: "button",
    textContent: "Resume",
    disabled: true,
    onClick: () => onResume(),
  });
  const cancelBtn = createEl(doc, "button", {
    className: "ppd-btn ppd-btn-danger",
    type: "button",
    textContent: "Cancel",
    disabled: true,
    onClick: () => onCancel(),
  });

  const statFolders = createEl(doc, "div", { className: "ppd-stat-val", textContent: "0" });
  const statQueued = createEl(doc, "div", { className: "ppd-stat-val", textContent: "0" });
  const statFiles = createEl(doc, "div", { className: "ppd-stat-val", textContent: "0" });
  const statGroups = createEl(doc, "div", { className: "ppd-stat-val", textContent: "0" });
  const statusLine = createEl(doc, "div", { className: "ppd-status-line", textContent: "Ready." });
  const cacheSummary = createEl(doc, "div", {
    className: "ppd-status-line",
    textContent: "IndexedDB cache: 0 files",
  });

  const importInput = createEl(doc, "input", {
    className: "ppd-hidden-input",
    type: "file",
    accept: "application/json,.json",
    onChange: () => {
      const file = importInput.files && importInput.files[0];
      if (file) {
        onImportJson(file);
        importInput.value = "";
      }
    },
  });

  const exportBtn = createEl(doc, "button", {
    className: "ppd-btn",
    type: "button",
    textContent: "Export JSON",
    onClick: () => onExportJson(),
  });
  const importBtn = createEl(doc, "button", {
    className: "ppd-btn",
    type: "button",
    textContent: "Import JSON",
    onClick: () => importInput.click(),
  });
  const clearCacheBtn = createEl(doc, "button", {
    className: "ppd-btn ppd-btn-danger",
    type: "button",
    textContent: "Clear Cache",
    onClick: () => onClearCache(),
  });
  const checkEmptyFoldersBtn = createEl(doc, "button", {
    className: "ppd-btn",
    type: "button",
    textContent: "Check Empty Folders",
    title: "Live-scan the selected scope for empty folders and empty folder trees",
    onClick: () => {
      onStartEmptyFoldersScan({
        scope: scopeSelect.value,
        folderId: folderIdInput.value.trim(),
        concurrency: Number(concurrencySelect.value),
        delayMs: Math.max(0, Number(delayInput.value) || 0),
      });
    },
  });

  const scanBody = createEl(doc, "div", { className: "ppd-scan-body" }, [
    createEl(doc, "div", { className: "ppd-row" }, [
      createEl(doc, "div", { className: "ppd-field" }, [
        createEl(doc, "label", { className: "ppd-label", textContent: "Scan Scope" }),
        scopeSelect,
      ]),
      createEl(doc, "div", { className: "ppd-field" }, [
        createEl(doc, "label", { className: "ppd-label", textContent: "Folder ID" }),
        folderIdInput,
      ]),
      createEl(doc, "div", { className: "ppd-field" }, [
        createEl(doc, "label", { className: "ppd-label", textContent: "Concurrency (2-4)" }),
        concurrencySelect,
      ]),
      createEl(doc, "div", { className: "ppd-field" }, [
        createEl(doc, "label", { className: "ppd-label", textContent: "Delay (ms)" }),
        delayInput,
      ]),
    ]),
    createEl(doc, "div", { className: "ppd-row" }, [
      startBtn,
      pauseBtn,
      resumeBtn,
      cancelBtn,
      exportBtn,
      importBtn,
      clearCacheBtn,
      checkEmptyFoldersBtn,
      importInput,
    ]),
    createEl(doc, "div", { className: "ppd-stats" }, [
      createEl(doc, "div", { className: "ppd-stat" }, [
        createEl(doc, "div", { className: "ppd-stat-label", textContent: "Folders Scanned" }),
        statFolders,
      ]),
      createEl(doc, "div", { className: "ppd-stat" }, [
        createEl(doc, "div", { className: "ppd-stat-label", textContent: "Folders Queued" }),
        statQueued,
      ]),
      createEl(doc, "div", { className: "ppd-stat" }, [
        createEl(doc, "div", { className: "ppd-stat-label", textContent: "Files Found" }),
        statFiles,
      ]),
      createEl(doc, "div", { className: "ppd-stat" }, [
        createEl(doc, "div", { className: "ppd-stat-label", textContent: "Dup Groups" }),
        statGroups,
      ]),
    ]),
    cacheSummary,
  ]);

  const toggleScanBtn = createEl(doc, "button", {
    className: "ppd-btn",
    type: "button",
    textContent: "Hide Scan/Cache",
    onClick: () => {
      const collapsed = scanBody.classList.toggle("collapsed");
      toggleScanBtn.textContent = collapsed ? "Show Scan/Cache" : "Hide Scan/Cache";
    },
  });

  // === M2/M3 Duplicate Review Controls ===
  let activeTier = "all";
  let customDhashThreshold = null;

  function updateDhashSliderLabel() {
    const val = Number(dhashSlider.value);
    const presetDefault = DHASH_PRESET_THRESHOLDS[presetSelect.value] ?? 7;
    const modeLabel =
      customDhashThreshold === null || val === presetDefault
        ? presetSelect.value.charAt(0).toUpperCase() + presetSelect.value.slice(1)
        : "Custom";
    dhashSliderLabel.textContent = `Max dHash Distance: ${val} (${modeLabel})`;
  }

  function emitFilterState() {
    onFilterChange({
      tier: activeTier,
      preset: presetSelect.value,
      folderSensitivity: folderSensitivitySelect.value,
      dhashThreshold: customDhashThreshold,
      visualDurationGuard: durationGuardCheckbox.checked,
      keyword: keywordInput.value,
      minSizeMb: Math.max(0, Number(minSizeInput.value) || 0),
      folderQuery: folderFilterInput.value,
      sortBy: sortSelect.value,
    });
  }

  const folderSensitivitySelect = createEl(
    doc,
    "select",
    {
      className: "ppd-select",
      onChange: emitFilterState,
    },
    [
      createEl(doc, "option", { value: "preset", textContent: "Preset (default)" }),
      createEl(doc, "option", { value: "partial", textContent: "Partial (>=25%, >=3 shared)" }),
    ]
  );
  folderSensitivitySelect.value = "preset";

  let batchExactBEligibleCount = 0;
  let isActionCurrentlyRunning = false;
  let isActionCurrentlyPaused = false;

  const batchExactBBtn = createEl(doc, "button", {
    className: "ppd-btn ppd-btn-warn",
    type: "button",
    textContent: "Batch 100% Folder B (0)",
    disabled: true,
    title: "Live-verified batch clean for 100%-contained Folder B copies with anti-chain keeper pinning",
    onClick: () =>
      onRequestBatchExactB({
        trashEmptyFolders: Boolean(trashEmptyFoldersCheckbox.checked),
      }),
  });

  const folderSensitivityBar = createEl(
    doc,
    "div",
    { className: "ppd-folder-sensitivity-bar collapsed" },
    [
      createEl(doc, "div", { className: "ppd-row" }, [
        createEl(doc, "span", {
          className: "ppd-label",
          textContent:
            "Folder Overlap Sensitivity (applies to Folders tab only; leaves global file preset unchanged):",
        }),
        folderSensitivitySelect,
      ]),
      batchExactBBtn,
    ]
  );

  const tierTabs = {};
  const tierDefs = [
    { id: "all", label: "All" },
    { id: "exact", label: "Exact T1" },
    { id: "visual", label: "Visual (dHash)" },
    { id: "duration", label: "Duration T3" },
    { id: "name", label: "Name T4" },
    { id: "folders", label: "Folders" },
  ];

  const tabsRow = createEl(
    doc,
    "div",
    { className: "ppd-tabs" },
    tierDefs.map((def) => {
      const btn = createEl(doc, "button", {
        className: `ppd-tab${def.id === "all" ? " active" : ""}`,
        type: "button",
        textContent: `${def.label} (0)`,
        onClick: () => {
          activeTier = def.id;
          for (const key of Object.keys(tierTabs)) {
            tierTabs[key].classList.toggle("active", key === activeTier);
          }
          folderSensitivityBar.classList.toggle("collapsed", activeTier !== "folders");
          emitFilterState();
        },
      });
      tierTabs[def.id] = btn;
      return btn;
    })
  );

  const presetSelect = createEl(
    doc,
    "select",
    {
      className: "ppd-select",
      onChange: () => {
        const nextDefault = DHASH_PRESET_THRESHOLDS[presetSelect.value] ?? 7;
        customDhashThreshold = null;
        dhashSlider.value = String(nextDefault);
        updateDhashSliderLabel();
        emitFilterState();
      },
    },
    [
      createEl(doc, "option", { value: "strict", textContent: "Strict (±1s / ≤4 bits / ≥90%)" }),
      createEl(doc, "option", { value: "balanced", textContent: "Balanced (±2s / ≤7 bits / ≥75%)" }),
      createEl(doc, "option", { value: "loose", textContent: "Loose (±3s / ≤10 bits / ≥60%)" }),
    ]
  );
  presetSelect.value = "balanced";

  const dhashSliderLabel = createEl(doc, "label", {
    className: "ppd-label",
    textContent: "Max dHash Distance: 7 (Balanced)",
  });
  const dhashSlider = createEl(doc, "input", {
    className: "ppd-slider",
    type: "range",
    min: "0",
    max: String(DHASH_MAX_THRESHOLD),
    step: "1",
    value: String(DHASH_PRESET_THRESHOLDS.balanced),
    onInput: () => {
      customDhashThreshold = Number(dhashSlider.value);
      updateDhashSliderLabel();
      emitFilterState();
    },
  });

  const durationGuardCheckbox = createEl(doc, "input", {
    type: "checkbox",
    checked: true,
    onChange: emitFilterState,
  });
  const durationGuardToggle = createEl(doc, "label", { className: "ppd-check-label" }, [
    durationGuardCheckbox,
    "Duration guard (±5s / 5%)",
  ]);

  // Thumbnail dHash Hashing Controls
  const hashStartBtn = createEl(doc, "button", {
    className: "ppd-btn ppd-btn-info",
    type: "button",
    textContent: "Hash Video Thumbnails",
    onClick: () => onStartHashing(),
  });
  const hashPauseBtn = createEl(doc, "button", {
    className: "ppd-btn",
    type: "button",
    textContent: "Pause",
    disabled: true,
    onClick: () => onPauseHashing(),
  });
  const hashResumeBtn = createEl(doc, "button", {
    className: "ppd-btn",
    type: "button",
    textContent: "Resume",
    disabled: true,
    onClick: () => onResumeHashing(),
  });
  const hashCancelBtn = createEl(doc, "button", {
    className: "ppd-btn ppd-btn-danger",
    type: "button",
    textContent: "Cancel",
    disabled: true,
    onClick: () => onCancelHashing(),
  });
  const hashProgressFill = createEl(doc, "div", { className: "ppd-progress-fill" });
  const hashProgressText = createEl(doc, "div", {
    className: "ppd-status-line",
    textContent: "Visual dHash: idle (0 hashed, 0 cached, 0 skipped, 0 failed).",
  });
  const dhashBar = createEl(doc, "div", { className: "ppd-dhash-bar" }, [
    createEl(doc, "div", { className: "ppd-row" }, [
      hashStartBtn,
      hashPauseBtn,
      hashResumeBtn,
      hashCancelBtn,
      createEl(doc, "div", { className: "ppd-slider-field" }, [dhashSliderLabel, dhashSlider]),
      durationGuardToggle,
    ]),
    createEl(doc, "div", { className: "ppd-progress-track" }, [hashProgressFill]),
    hashProgressText,
  ]);

  const keywordInput = createEl(doc, "input", {
    className: "ppd-input",
    type: "text",
    placeholder: "Search filename, path, or hash...",
    onInput: emitFilterState,
  });

  const minSizeInput = createEl(doc, "input", {
    className: "ppd-input",
    type: "number",
    min: "0",
    step: "10",
    value: "0",
    placeholder: "Min MB",
    onInput: emitFilterState,
  });

  const folderFilterInput = createEl(doc, "input", {
    className: "ppd-input",
    type: "text",
    placeholder: "Filter or select folder path...",
    onInput: emitFilterState,
  });

  const sortSelect = createEl(
    doc,
    "select",
    { className: "ppd-select", onChange: emitFilterState },
    [
      createEl(doc, "option", { value: "size", textContent: "Sort items: Size" }),
      createEl(doc, "option", { value: "date", textContent: "Sort items: Date" }),
      createEl(doc, "option", { value: "path", textContent: "Sort items: Path" }),
      createEl(doc, "option", { value: "name", textContent: "Sort items: Name" }),
    ]
  );

  // Smart Keep-1 & Selection Toolbar
  const keepRuleSelect = createEl(
    doc,
    "select",
    { className: "ppd-select" },
    KEEP_ONE_RULES.map((r) => createEl(doc, "option", { value: r.id, textContent: r.label }))
  );

  const preferredFolderInput = createEl(doc, "input", {
    className: "ppd-input",
    type: "text",
    placeholder: "Preferred folder (for Keep Preferred Folder)",
  });

  const autoSelectExactBtn = createEl(doc, "button", {
    className: "ppd-btn ppd-btn-info",
    type: "button",
    textContent: "Auto-Select Exact (T1)",
    onClick: () =>
      onAutoSelect({
        rule: keepRuleSelect.value,
        preferredFolder: preferredFolderInput.value.trim(),
        tiers: ["exact"],
      }),
  });

  const autoSelectExactPageBtn = createEl(doc, "button", {
    className: "ppd-btn ppd-btn-info",
    type: "button",
    title: "Apply Keep-1 to Tier 1 Exact groups on the current page only (clears off-page selection)",
    textContent: "Auto-Select T1 (This Page)",
    onClick: () =>
      onAutoSelect({
        rule: keepRuleSelect.value,
        preferredFolder: preferredFolderInput.value.trim(),
        tiers: ["exact"],
        currentPageOnly: true,
      }),
  });

  const autoSelectTabBtn = createEl(doc, "button", {
    className: "ppd-btn",
    type: "button",
    textContent: "Auto-Select Active Tab",
    onClick: () =>
      onAutoSelect({
        rule: keepRuleSelect.value,
        preferredFolder: preferredFolderInput.value.trim(),
        // Default to Tier 1 Exact on All or Folders tab; only select Visual/Duration/Name when explicitly on that tab
        tiers: activeTier === "all" || activeTier === "folders" ? ["exact"] : [activeTier],
      }),
  });

  const selectByFolderBtn = createEl(doc, "button", {
    className: "ppd-btn",
    type: "button",
    textContent: "Select by Folder",
    onClick: () => onSelectByFolder(folderFilterInput.value.trim()),
  });

  const invertSelBtn = createEl(doc, "button", {
    className: "ppd-btn",
    type: "button",
    textContent: "Invert",
    onClick: () => onInvertSelection(),
  });

  const clearSelBtn = createEl(doc, "button", {
    className: "ppd-btn",
    type: "button",
    textContent: "Clear Selection",
    onClick: () => onClearSelection(),
  });

  // Safe Cleanup Action Bar
  const quarantineBtn = createEl(doc, "button", {
    className: "ppd-btn ppd-btn-warn",
    type: "button",
    textContent: "Quarantine (_Duplicates_Review)",
    disabled: true,
    onClick: () => onRequestQuarantine(),
  });

  const undoMoveBtn = createEl(doc, "button", {
    className: "ppd-btn ppd-btn-primary",
    type: "button",
    textContent: "1-Click Undo Move",
    disabled: true,
    onClick: () => onUndoMove(),
  });

  const downloadReceiptBtn = createEl(doc, "button", {
    className: "ppd-btn",
    type: "button",
    textContent: "Download Receipt",
    disabled: true,
    onClick: () => onDownloadReceipt(),
  });

  const autoDownloadReceiptCheckbox = createEl(doc, "input", {
    type: "checkbox",
    checked: false,
    onChange: () => onAutoDownloadReceiptChange(Boolean(autoDownloadReceiptCheckbox.checked)),
  });

  const autoDownloadReceiptToggle = createEl(
    doc,
    "label",
    {
      className: "ppd-check-label",
      title:
        "When enabled, automatically downloads the Undo Receipt JSON file after Quarantine, Merge, or Batch Merge (receipts are always saved to IndexedDB)",
    },
    [autoDownloadReceiptCheckbox, "Auto-download Receipt JSON"]
  );

  const trashEmptyFoldersCheckbox = createEl(doc, "input", {
    type: "checkbox",
    checked: false,
  });

  const trashEmptyFoldersToggle = createEl(
    doc,
    "label",
    {
      className: "ppd-check-label",
      title:
        "Verifies via PikPak API that affected folders have 0 remaining files/subfolders before trashing them",
    },
    [trashEmptyFoldersCheckbox, "Trash empty folders after Delete"]
  );

  const trashBtn = createEl(doc, "button", {
    className: "ppd-btn ppd-btn-danger",
    type: "button",
    textContent: "Move to Trash",
    disabled: true,
    onClick: () =>
      onRequestTrash({ trashEmptyFolders: Boolean(trashEmptyFoldersCheckbox.checked) }),
  });

  const pauseActionBtn = createEl(doc, "button", {
    className: "ppd-btn",
    type: "button",
    textContent: "Pause Action",
    disabled: true,
    onClick: () => {
      if (isActionCurrentlyPaused) {
        onResumeAction();
      } else {
        onPauseAction();
      }
    },
  });

  const cancelActionBtn = createEl(doc, "button", {
    className: "ppd-btn ppd-btn-danger",
    type: "button",
    textContent: "Cancel Action",
    disabled: true,
    onClick: () => onCancelAction(),
  });

  // Protected Folders Whitelist Manager Panel
  const protectedInput = createEl(doc, "input", {
    className: "ppd-input",
    type: "text",
    placeholder: "Add protected folder path (e.g. /Favorites or /Archive/Keep)",
  });
  const addProtectedBtn = createEl(doc, "button", {
    className: "ppd-btn ppd-btn-primary",
    type: "button",
    textContent: "Add Protected Folder",
    onClick: () => {
      const val = protectedInput.value.trim();
      if (!val) return;
      onAddProtectedFolder(val);
      protectedInput.value = "";
    },
  });
  const protectedChips = createEl(doc, "div", { className: "ppd-protected-chips" }, [
    createEl(doc, "span", {
      className: "ppd-label",
      textContent: "No protected folders configured yet. Files in protected folders are never auto-selected.",
    }),
  ]);
  const protectedPanel = createEl(doc, "div", { className: "ppd-protected-panel collapsed" }, [
    createEl(doc, "div", { className: "ppd-row" }, [
      createEl(doc, "div", { className: "ppd-field" }, [protectedInput]),
      addProtectedBtn,
    ]),
    protectedChips,
  ]);
  const toggleProtectedBtn = createEl(doc, "button", {
    className: "ppd-btn",
    type: "button",
    textContent: "Protected Folders (0)",
    onClick: () => {
      protectedPanel.classList.toggle("collapsed");
    },
  });

  // Dismissed ("Not a Duplicate") Restore Panel
  const restoreAllDismissedBtn = createEl(doc, "button", {
    className: "ppd-btn ppd-btn-sm ppd-btn-warn",
    type: "button",
    textContent: "Restore All",
    disabled: true,
    onClick: () => onRestoreAllDismissed(),
  });
  const dismissedList = createEl(doc, "div", { className: "ppd-dismissed-list" }, [
    createEl(doc, "span", {
      className: "ppd-label",
      textContent:
        "No dismissed groups yet. Click 'Not a Duplicate' on any group card to hide false positives.",
    }),
  ]);
  const dismissedPanel = createEl(doc, "div", { className: "ppd-dismissed-panel collapsed" }, [
    createEl(doc, "div", { className: "ppd-dismissed-header" }, [
      createEl(doc, "span", {
        className: "ppd-label",
        textContent: "Dismissed groups stay hidden across refreshes, presets, and rescans until restored.",
      }),
      restoreAllDismissedBtn,
    ]),
    dismissedList,
  ]);
  const toggleDismissedBtn = createEl(doc, "button", {
    className: "ppd-btn",
    type: "button",
    textContent: "Dismissed (0)",
    onClick: () => {
      dismissedPanel.classList.toggle("collapsed");
    },
  });

  const groupsContainer = createEl(doc, "div", { className: "ppd-groups-list" }, [
    createEl(doc, "div", {
      className: "ppd-empty",
      textContent: "No duplicate groups yet. Run a scan or import a cached JSON file.",
    }),
  ]);

  // Confirmation Modal inside Shadow DOM
  const confirmTitle = createEl(doc, "h3", { className: "ppd-confirm-title", textContent: "" });
  const confirmSummary = createEl(doc, "div", { className: "ppd-confirm-summary", textContent: "" });
  const confirmPreviewBox = createEl(doc, "div", { className: "ppd-confirm-preview" });
  const confirmNote = createEl(doc, "div", { className: "ppd-confirm-note", textContent: "" });
  const confirmLockAlert = createEl(doc, "div", { className: "ppd-lock-alert", textContent: "" });
  let confirmCallback = null;

  const confirmCancelBtn = createEl(doc, "button", {
    className: "ppd-btn",
    type: "button",
    textContent: "Cancel",
    onClick: () => closeConfirmModal(),
  });

  const confirmProceedBtn = createEl(doc, "button", {
    className: "ppd-btn ppd-btn-danger",
    type: "button",
    textContent: "Confirm",
    onClick: () => {
      const fn = confirmCallback;
      closeConfirmModal();
      if (typeof fn === "function") fn();
    },
  });

  const confirmOverlay = createEl(doc, "div", { className: "ppd-confirm-overlay" }, [
    createEl(doc, "div", { className: "ppd-confirm-dialog" }, [
      confirmTitle,
      confirmSummary,
      confirmPreviewBox,
      confirmNote,
      confirmLockAlert,
      createEl(doc, "div", { className: "ppd-row" }, [confirmCancelBtn, confirmProceedBtn]),
    ]),
  ]);

  function clearConfirmPreview() {
    while (confirmPreviewBox.firstChild) {
      confirmPreviewBox.removeChild(confirmPreviewBox.firstChild);
    }
    confirmPreviewBox.classList.remove("visible");
  }

  function renderMergePreviewSection(titleText, files) {
    if (!Array.isArray(files) || files.length === 0) return null;
    const listEl = createEl(
      doc,
      "div",
      { className: "ppd-confirm-file-list" },
      files.map((f) =>
        createEl(doc, "div", {
          textContent: `${f.name || f.id} (${formatByteSize(f.size || 0)})`,
        })
      )
    );
    return createEl(doc, "div", { className: "ppd-confirm-file-section" }, [
      createEl(doc, "span", { className: "ppd-label", textContent: titleText }),
      listEl,
    ]);
  }

  function openConfirmModal({
    mode = "default",
    folder = null,
    sharedFiles = [],
    side = "B",
    plan = null,
    pageFolderGroups = [],
    allFolderGroups = [],
    protectedFolders = [],
    quarantineFolderId = "",
    quarantineFolderName = "_Duplicates_Review",
    trashEmptyFolders = false,
    staleWarning = "",
    title = "",
    summary = "",
    extraNote = "",
    proceedLabel = "",
    proceedClass = "ppd-btn ppd-btn-danger",
    lockBlocked = false,
    lockMessage = "",
    onConfirm = null,
  }) {
    clearConfirmPreview();

    let resolvedTitle = title;
    let resolvedSummary = summary;
    let resolvedNote = extraNote || "";
    let resolvedProceedLabel = proceedLabel || "Confirm";
    let resolvedProceedClass = proceedClass || "ppd-btn ppd-btn-danger";
    let resolvedBlocked = Boolean(lockBlocked);

    if (mode === "batch-exact-b") {
      resolvedTitle = title || "Batch Clean 100% Folder B";
      resolvedSummary =
        summary ||
        "Live-verified batch cleanup for 100%-contained Folder B copies. Anti-chain keeper pinning guarantees every kept Folder A is protected from deletion across overlapping chains.";

      const scopeSelectModal = createEl(doc, "select", { className: "ppd-select" }, [
        createEl(doc, "option", { value: "page", textContent: "This Page only" }),
        createEl(doc, "option", { value: "all", textContent: "All Filtered Folders" }),
      ]);
      scopeSelectModal.value = "page";

      const exactnessSelectModal = createEl(doc, "select", { className: "ppd-select" }, [
        createEl(doc, "option", {
          value: "contained",
          textContent: "100% Contained B (all files in B exist in A)",
        }),
        createEl(doc, "option", {
          value: "identical",
          textContent: "100% Identical only (Jaccard 100%)",
        }),
      ]);
      exactnessSelectModal.value = "contained";

      const actionModeSelectModal = createEl(doc, "select", { className: "ppd-select" }, [
        createEl(doc, "option", {
          value: "merge",
          textContent: "Merge / Quarantine B -> A (Undoable — recommended)",
        }),
        createEl(doc, "option", {
          value: "trash",
          textContent: "Trash Whole Folder B (Fast — live-verified 100% only)",
        }),
      ]);
      actionModeSelectModal.value = "merge";

      const summaryCountsWrap = createEl(doc, "div", { className: "ppd-confirm-counts" });
      const pairListWrap = createEl(doc, "div", { className: "ppd-confirm-file-list" });
      const pairListSection = createEl(doc, "div", { className: "ppd-confirm-file-section" }, [
        createEl(doc, "span", { className: "ppd-label", textContent: "Planned Folder B -> Folder A Pairs" }),
        pairListWrap,
      ]);

      confirmPreviewBox.appendChild(
        createEl(doc, "div", { className: "ppd-row" }, [
          createEl(doc, "div", { className: "ppd-field" }, [
            createEl(doc, "label", { className: "ppd-label", textContent: "Scope" }),
            scopeSelectModal,
          ]),
          createEl(doc, "div", { className: "ppd-field" }, [
            createEl(doc, "label", { className: "ppd-label", textContent: "Exactness" }),
            exactnessSelectModal,
          ]),
        ])
      );
      confirmPreviewBox.appendChild(
        createEl(doc, "div", { className: "ppd-field" }, [
          createEl(doc, "label", { className: "ppd-label", textContent: "Action Mode" }),
          actionModeSelectModal,
        ])
      );
      confirmPreviewBox.appendChild(summaryCountsWrap);
      confirmPreviewBox.appendChild(pairListSection);
      confirmPreviewBox.classList.add("visible");

      let currentBatchPlan = null;

      function refreshBatchPreview() {
        const scope = scopeSelectModal.value === "all" ? "all" : "page";
        const requireExactJaccard = exactnessSelectModal.value === "identical";
        const actionMode = actionModeSelectModal.value === "trash" ? "trash" : "merge";
        const sourceGroups = scope === "all" ? allFolderGroups : pageFolderGroups;

        currentBatchPlan = buildBatchExactBPlan(sourceGroups, {
          protectedFolders,
          quarantineFolderId,
          quarantineFolderName,
          requireExactJaccard,
        });

        while (summaryCountsWrap.firstChild) {
          summaryCountsWrap.removeChild(summaryCountsWrap.firstChild);
        }
        summaryCountsWrap.appendChild(
          createEl(doc, "span", {
            className: "ppd-badge ppd-badge-recoverable",
            textContent: `Pairs: ${currentBatchPlan.pairs.length} • Files: ${currentBatchPlan.totalFiles} • Recoverable: ${formatByteSize(currentBatchPlan.totalBytes)}`,
          })
        );
        summaryCountsWrap.appendChild(
          createEl(doc, "span", {
            className: "ppd-badge",
            textContent: `Skipped chain: ${currentBatchPlan.skippedChain}`,
          })
        );
        summaryCountsWrap.appendChild(
          createEl(doc, "span", {
            className: "ppd-badge",
            textContent: `Skipped protected: ${currentBatchPlan.skippedProtected}`,
          })
        );

        while (pairListWrap.firstChild) {
          pairListWrap.removeChild(pairListWrap.firstChild);
        }
        if (currentBatchPlan.pairs.length === 0) {
          pairListWrap.appendChild(
            createEl(doc, "div", {
              textContent: "No eligible 100% Folder B pairs match the selected scope and exactness.",
            })
          );
        } else {
          for (const p of currentBatchPlan.pairs) {
            pairListWrap.appendChild(
              createEl(doc, "div", {
                textContent: `${p.folderB.path} -> ${p.folderA.path} (${p.fileCount} files, ${formatByteSize(p.totalBytes)})`,
              })
            );
          }
        }

        const modeNote =
          actionMode === "trash"
            ? "Fast Trash Mode: Each Folder B is live-verified before trashing. Any Folder B with live subfolders or any live file missing an exact hash+size match in Folder A is automatically skipped."
            : trashEmptyFolders
            ? "Undoable Merge Mode: Moves any live unique files to A, quarantines 100% shared files into ONE combined 1-Click Undo receipt, skips pairs with live filename conflicts, and trashes Folder B only if live-verified completely empty."
            : "Undoable Merge Mode: Moves any live unique files to A, quarantines 100% shared files into ONE combined 1-Click Undo receipt, and skips pairs with live filename conflicts (empty Folder B containers are kept while 'Trash empty folders' is OFF).";

        confirmNote.textContent = modeNote;
        confirmNote.classList.add("visible");

        const hasPairs = currentBatchPlan.pairs.length > 0;
        confirmProceedBtn.disabled = !hasPairs;
        confirmProceedBtn.className =
          actionMode === "trash" ? "ppd-btn ppd-btn-danger" : "ppd-btn ppd-btn-primary";
        confirmProceedBtn.textContent =
          actionMode === "trash"
            ? `Trash ${currentBatchPlan.pairs.length} Folder(s) B`
            : `Merge / Quarantine ${currentBatchPlan.pairs.length} Folder(s) B`;
        confirmCallback = hasPairs
          ? () => {
              if (typeof onConfirm === "function") {
                onConfirm({
                  plan: currentBatchPlan,
                  mode: actionMode,
                  scope,
                  requireExactJaccard,
                });
              }
            }
          : null;
      }

      scopeSelectModal.addEventListener("change", refreshBatchPreview);
      exactnessSelectModal.addEventListener("change", refreshBatchPreview);
      actionModeSelectModal.addEventListener("change", refreshBatchPreview);

      confirmTitle.textContent = resolvedTitle;
      confirmSummary.textContent = resolvedSummary;
      confirmLockAlert.textContent = "";
      confirmLockAlert.classList.remove("visible");
      refreshBatchPreview();
      confirmOverlay.classList.add("open");
      return;
    } else if (mode === "trash-folder" && folder) {
      const sideLabel = side === "A" ? "Folder A" : "Folder B";
      const totalFiles = Math.max(0, Number(folder.fileCount) || 0);
      const sharedCount = Array.isArray(sharedFiles) ? sharedFiles.length : 0;
      const uniqueFiles = Math.max(0, totalFiles - sharedCount);
      const folderPath = folder.path || "/";
      const totalSizeLabel = formatByteSize(folder.totalBytes || 0);

      resolvedTitle = title || `Confirm Trash ${sideLabel}`;
      resolvedSummary =
        summary ||
        `Move entire folder "${folderPath}" (${totalFiles} total file(s), ${sharedCount} shared file(s), ${totalSizeLabel}) to PikPak Trash. Any subfolders inside it will also move to PikPak Trash (recoverable from PikPak Trash).`;
      resolvedNote =
        extraNote ||
        (uniqueFiles > 0
          ? `WARNING: This folder has ${uniqueFiles} non-shared file(s) that will ALSO be moved to PikPak Trash!`
          : `Note: Any subfolders inside "${folderPath}" will also move to PikPak Trash (recoverable from PikPak Trash).`);
      resolvedProceedLabel = proceedLabel || `Trash ${sideLabel}`;
      resolvedProceedClass = proceedClass || "ppd-btn ppd-btn-danger";
    } else if (mode === "merge-folders" && plan) {
      const moveCount = Array.isArray(plan.toMove) ? plan.toMove.length : 0;
      const quarCount = Array.isArray(plan.toQuarantine) ? plan.toQuarantine.length : 0;
      const conflictCount = Array.isArray(plan.conflicts) ? plan.conflicts.length : 0;
      const srcPath = (plan.sourceFolder && plan.sourceFolder.path) || "/";
      const tgtPath = (plan.targetFolder && plan.targetFolder.path) || "/";

      resolvedTitle = title || (staleWarning ? "Reconfirm Updated Folder Merge" : "Confirm Folder Merge");
      resolvedSummary =
        summary ||
        "Live-verified merge of direct child files only. Subfolders are never moved or trashed, and 1-Click Undo restores both moved and quarantined files back to the source folder.";

      confirmPreviewBox.appendChild(
        createEl(doc, "div", { className: "ppd-confirm-paths" }, [
          createEl(doc, "div", { textContent: `Source: ${srcPath}` }),
          createEl(doc, "div", { textContent: `Target: ${tgtPath}` }),
        ])
      );
      confirmPreviewBox.appendChild(
        createEl(doc, "div", { className: "ppd-confirm-counts" }, [
          createEl(doc, "span", {
            className: "ppd-badge ppd-badge-recoverable",
            textContent: `Move to target: ${moveCount} (${formatByteSize(plan.totalMoveBytes || 0)})`,
          }),
          createEl(doc, "span", {
            className: "ppd-badge",
            textContent: `Quarantine shared: ${quarCount} (${formatByteSize(plan.totalQuarantineBytes || 0)})`,
          }),
          createEl(doc, "span", {
            className: "ppd-badge",
            textContent: `Conflicts (left in source): ${conflictCount}`,
          }),
        ])
      );

      const moveSec = renderMergePreviewSection(`Files to Move to Target (${moveCount})`, plan.toMove);
      const quarSec = renderMergePreviewSection(
        `Shared Duplicates to Quarantine (${quarCount})`,
        plan.toQuarantine
      );
      const confSec = renderMergePreviewSection(
        `Filename Conflicts — Left Untouched in Source (${conflictCount})`,
        plan.conflicts
      );
      if (moveSec) confirmPreviewBox.appendChild(moveSec);
      if (quarSec) confirmPreviewBox.appendChild(quarSec);
      if (confSec) confirmPreviewBox.appendChild(confSec);
      confirmPreviewBox.classList.add("visible");

      const notes = [];
      if (staleWarning) notes.push(staleWarning);
      if (conflictCount > 0) {
        notes.push(
          `${conflictCount} filename conflict(s) with different content will be left untouched in "${srcPath}" (never overwritten or auto-renamed).`
        );
      }
      if (trashEmptyFolders) {
        notes.push(
          `Empty-folder cleanup is ON: "${srcPath}" will be moved to PikPak Trash only if live-verified completely empty after merge.`
        );
      }
      if (moveCount === 0 && quarCount === 0) {
        notes.push("No direct child files to move or quarantine.");
        resolvedBlocked = true;
      }
      resolvedNote = extraNote || notes.join(" ");
      resolvedProceedLabel = proceedLabel || `Merge (${moveCount} Move, ${quarCount} Quarantine)`;
      resolvedProceedClass = proceedClass || "ppd-btn ppd-btn-primary";
    }

    confirmTitle.textContent = resolvedTitle;
    confirmSummary.textContent = resolvedSummary;
    confirmNote.textContent = resolvedNote;
    confirmNote.classList.toggle("visible", Boolean(resolvedNote));
    confirmProceedBtn.textContent = resolvedProceedLabel;
    confirmProceedBtn.className = resolvedProceedClass;
    confirmProceedBtn.disabled = resolvedBlocked;
    confirmLockAlert.textContent = lockMessage;
    confirmLockAlert.classList.toggle("visible", Boolean(resolvedBlocked && lockMessage));
    confirmCallback = resolvedBlocked ? null : onConfirm;
    confirmOverlay.classList.add("open");
  }

  function closeConfirmModal() {
    confirmOverlay.classList.remove("open");
    clearConfirmPreview();
    confirmCallback = null;
  }

  // Inline Quick Video Preview Modal inside Shadow DOM
  const previewTitle = createEl(doc, "h3", { className: "ppd-preview-title", textContent: "" });
  const previewVideo = createEl(doc, "video", {
    className: "ppd-preview-video",
    controls: "controls",
    preload: "metadata",
  });
  const previewImg = createEl(doc, "img", {
    className: "ppd-preview-img",
    alt: "Video thumbnail preview",
  });
  const previewNote = createEl(doc, "div", { className: "ppd-preview-note", textContent: "" });
  let currentPreviewItem = null;
  const previewRetryBtn = createEl(doc, "button", {
    className: "ppd-btn ppd-btn-info ppd-btn-sm ppd-preview-retry",
    type: "button",
    textContent: "Retry Stream",
    onClick: () => {
      if (currentPreviewItem) {
        onRetryPreview(currentPreviewItem);
      }
    },
  });

  const previewMetaName = createEl(doc, "div", { className: "ppd-preview-meta-val", textContent: "" });
  const previewMetaPath = createEl(doc, "div", { className: "ppd-preview-meta-val", textContent: "" });
  const previewMetaSize = createEl(doc, "div", { className: "ppd-preview-meta-val", textContent: "" });
  const previewMetaDuration = createEl(doc, "div", { className: "ppd-preview-meta-val", textContent: "" });
  const previewMetaRes = createEl(doc, "div", { className: "ppd-preview-meta-val", textContent: "" });
  const previewMetaDhash = createEl(doc, "div", { className: "ppd-preview-meta-val", textContent: "" });

  function resetPreviewVideo() {
    try {
      previewVideo.pause();
    } catch {
      // ignore pause errors
    }
    previewVideo.removeAttribute("src");
    previewVideo.src = "";
    try {
      previewVideo.load();
    } catch {
      // ignore load errors
    }
    previewVideo.classList.remove("visible");
  }

  previewVideo.addEventListener("error", () => {
    if (!previewVideo.classList.contains("visible")) return;
    resetPreviewVideo();
    previewRetryBtn.classList.add("visible");
    previewNote.textContent =
      "Video stream expired or format unsupported by browser — click Retry Stream to fetch a fresh signed link, or use Open Folder to play in PikPak.";
  });

  function renderPreviewMeta(item) {
    previewTitle.textContent = item && item.name ? item.name : "Quick Preview";
    previewMetaName.textContent = (item && item.name) || "--";
    previewMetaPath.textContent = (item && item.path) || "--";
    previewMetaSize.textContent = formatByteSize(item ? item.size : 0);
    previewMetaDuration.textContent = formatDurationLabel(item ? item.duration : null);
    previewMetaRes.textContent =
      item && item.width && item.height ? `${item.width}x${item.height}` : "--";
    previewMetaDhash.textContent = (item && item.dhash) || "--";
  }

  function closePreviewModal() {
    const wasOpen = previewOverlay.classList.contains("open");
    currentPreviewItem = null;
    resetPreviewVideo();
    previewImg.removeAttribute("src");
    previewImg.classList.remove("visible");
    previewRetryBtn.classList.remove("visible");
    previewNote.textContent = "";
    previewOverlay.classList.remove("open");
    if (wasOpen) {
      onClosePreview();
    }
  }

  function openPreviewModal(item) {
    currentPreviewItem = item || null;
    resetPreviewVideo();
    previewRetryBtn.classList.remove("visible");
    renderPreviewMeta(item);
    if (item && typeof item.thumbnail_link === "string" && item.thumbnail_link.startsWith("https://")) {
      previewImg.src = item.thumbnail_link;
      previewImg.classList.add("visible");
    } else {
      previewImg.removeAttribute("src");
      previewImg.classList.remove("visible");
    }
    previewNote.textContent = "Loading video stream from PikPak...";
    previewOverlay.classList.add("open");
  }

  function setPreviewDetail({ item = null, streamUrl = "", thumbnailUrl = "", error = "" } = {}) {
    if (item) {
      currentPreviewItem = item;
      renderPreviewMeta(item);
    }
    if (typeof thumbnailUrl === "string" && thumbnailUrl.startsWith("https://")) {
      previewImg.src = thumbnailUrl;
      previewImg.classList.add("visible");
    }
    if (error) {
      resetPreviewVideo();
      previewRetryBtn.classList.add("visible");
      previewNote.textContent = `Stream unavailable (${error}) — click Retry Stream to request a fresh link, or inspect thumbnail preview below.`;
      return;
    }
    if (typeof streamUrl === "string" && streamUrl.startsWith("https://")) {
      previewRetryBtn.classList.remove("visible");
      previewVideo.src = streamUrl;
      previewVideo.classList.add("visible");
      previewNote.textContent = "";
    } else {
      resetPreviewVideo();
      previewRetryBtn.classList.add("visible");
      previewNote.textContent =
        "No playable HTTPS stream returned (file may be non-video or transcoding unavailable) — showing thumbnail preview only.";
    }
  }

  const previewCloseBtn = createEl(doc, "button", {
    className: "ppd-close",
    type: "button",
    title: "Close preview",
    textContent: "×",
    onClick: closePreviewModal,
  });

  const previewOverlay = createEl(
    doc,
    "div",
    {
      className: "ppd-preview-overlay",
      onClick: (ev) => {
        if (ev.target === previewOverlay) closePreviewModal();
      },
    },
    [
      createEl(doc, "div", { className: "ppd-preview-dialog" }, [
        createEl(doc, "div", { className: "ppd-preview-header" }, [previewTitle, previewCloseBtn]),
        createEl(doc, "div", { className: "ppd-preview-stage" }, [
          previewVideo,
          previewImg,
          previewNote,
          previewRetryBtn,
        ]),
        createEl(doc, "div", { className: "ppd-preview-meta" }, [
          createEl(doc, "div", { className: "ppd-preview-meta-row full" }, [
            createEl(doc, "span", { className: "ppd-label", textContent: "Filename" }),
            previewMetaName,
          ]),
          createEl(doc, "div", { className: "ppd-preview-meta-row full" }, [
            createEl(doc, "span", { className: "ppd-label", textContent: "Full Path" }),
            previewMetaPath,
          ]),
          createEl(doc, "div", { className: "ppd-preview-meta-row" }, [
            createEl(doc, "span", { className: "ppd-label", textContent: "Size" }),
            previewMetaSize,
          ]),
          createEl(doc, "div", { className: "ppd-preview-meta-row" }, [
            createEl(doc, "span", { className: "ppd-label", textContent: "Duration" }),
            previewMetaDuration,
          ]),
          createEl(doc, "div", { className: "ppd-preview-meta-row" }, [
            createEl(doc, "span", { className: "ppd-label", textContent: "Resolution" }),
            previewMetaRes,
          ]),
          createEl(doc, "div", { className: "ppd-preview-meta-row" }, [
            createEl(doc, "span", { className: "ppd-label", textContent: "Visual dHash" }),
            previewMetaDhash,
          ]),
        ]),
      ]),
    ]
  );

  // Empty Folders Live Scanner Modal
  let emptyFoldersCandidates = [];
  const emptyFoldersSelectedIds = new Set();
  let emptyFoldersScanState = "idle"; // idle | running | paused | paused-auth | cancelled | completed | error
  let isScanCurrentlyActive = false;

  const emptyFoldersProgressText = createEl(doc, "div", {
    className: "ppd-empty-progress",
    textContent: "Folders checked: 0 • Empty found: 0",
  });
  const emptyFoldersPauseBtn = createEl(doc, "button", {
    className: "ppd-btn",
    type: "button",
    textContent: "Pause",
    disabled: true,
    onClick: () => onPauseEmptyFoldersScan(),
  });
  const emptyFoldersResumeBtn = createEl(doc, "button", {
    className: "ppd-btn",
    type: "button",
    textContent: "Resume",
    disabled: true,
    onClick: () => onResumeEmptyFoldersScan(),
  });
  const emptyFoldersCancelBtn = createEl(doc, "button", {
    className: "ppd-btn ppd-btn-danger",
    type: "button",
    textContent: "Cancel",
    disabled: true,
    onClick: () => onCancelEmptyFoldersScan(),
  });
  const emptyFoldersTopmostCheckbox = createEl(doc, "input", {
    type: "checkbox",
    checked: true,
    onChange: () => renderEmptyFoldersList(),
  });
  const emptyFoldersTopmostToggle = createEl(
    doc,
    "label",
    {
      className: "ppd-check-label",
      title: "Show only topmost empty folders so trashing a parent cleans its empty subfolders in one call",
    },
    [emptyFoldersTopmostCheckbox, "Topmost empty folders only"]
  );
  const emptyFoldersSelectAllBtn = createEl(doc, "button", {
    className: "ppd-btn",
    type: "button",
    textContent: "Select All",
    disabled: true,
    onClick: () => {
      for (const c of getVisibleEmptyCandidates()) {
        emptyFoldersSelectedIds.add(c.id);
      }
      renderEmptyFoldersList();
    },
  });
  const emptyFoldersClearBtn = createEl(doc, "button", {
    className: "ppd-btn",
    type: "button",
    textContent: "Clear",
    disabled: true,
    onClick: () => {
      emptyFoldersSelectedIds.clear();
      renderEmptyFoldersList();
    },
  });
  const emptyFoldersTrashBtn = createEl(doc, "button", {
    className: "ppd-btn ppd-btn-danger",
    type: "button",
    textContent: "Trash Selected Empty Folders (0)",
    disabled: true,
    onClick: () => {
      const selected = getVisibleEmptyCandidates().filter((c) => emptyFoldersSelectedIds.has(c.id));
      if (selected.length === 0) return;
      onRequestTrashEmptyFolders(selected);
    },
  });
  const emptyFoldersListEl = createEl(doc, "div", { className: "ppd-empty-list" }, [
    createEl(doc, "div", {
      className: "ppd-empty",
      textContent: "Ready to scan for empty folders.",
    }),
  ]);
  const emptyFoldersCloseBtn = createEl(doc, "button", {
    className: "ppd-close",
    type: "button",
    title: "Close",
    textContent: "×",
    onClick: () => {
      closeEmptyFoldersModal();
      onCloseEmptyFolders();
    },
  });
  const emptyFoldersOverlay = createEl(doc, "div", { className: "ppd-empty-overlay" }, [
    createEl(doc, "div", { className: "ppd-empty-dialog" }, [
      createEl(doc, "div", { className: "ppd-empty-header" }, [
        createEl(doc, "h3", { className: "ppd-confirm-title", textContent: "Empty Folders" }),
        emptyFoldersCloseBtn,
      ]),
      emptyFoldersProgressText,
      createEl(doc, "div", { className: "ppd-row" }, [
        emptyFoldersPauseBtn,
        emptyFoldersResumeBtn,
        emptyFoldersCancelBtn,
        emptyFoldersTopmostToggle,
      ]),
      createEl(doc, "div", { className: "ppd-row" }, [
        emptyFoldersSelectAllBtn,
        emptyFoldersClearBtn,
        emptyFoldersTrashBtn,
      ]),
      emptyFoldersListEl,
    ]),
  ]);

  function getVisibleEmptyCandidates() {
    const topmostOnly = Boolean(emptyFoldersTopmostCheckbox.checked);
    return topmostOnly
      ? emptyFoldersCandidates.filter((c) => c && c.isTopmostEmpty)
      : emptyFoldersCandidates.slice();
  }

  function syncEmptyFoldersActionButtons() {
    const scanning =
      emptyFoldersScanState === "running" ||
      emptyFoldersScanState === "paused" ||
      emptyFoldersScanState === "paused-auth";
    const visible = getVisibleEmptyCandidates();
    let selectedVisibleCount = 0;
    for (const c of visible) {
      if (emptyFoldersSelectedIds.has(c.id)) selectedVisibleCount += 1;
    }
    emptyFoldersSelectAllBtn.disabled = scanning || isActionCurrentlyRunning || visible.length === 0;
    emptyFoldersClearBtn.disabled = scanning || isActionCurrentlyRunning || selectedVisibleCount === 0;
    emptyFoldersTrashBtn.textContent = `Trash Selected Empty Folders (${selectedVisibleCount})`;
    emptyFoldersTrashBtn.disabled = scanning || isActionCurrentlyRunning || selectedVisibleCount === 0;
  }

  function syncCheckEmptyFoldersBtnState() {
    const emptyScanActive =
      emptyFoldersScanState === "running" ||
      emptyFoldersScanState === "paused" ||
      emptyFoldersScanState === "paused-auth";
    checkEmptyFoldersBtn.disabled =
      isScanCurrentlyActive || isActionCurrentlyRunning || emptyScanActive;
  }

  function renderEmptyFoldersList() {
    while (emptyFoldersListEl.firstChild) {
      emptyFoldersListEl.removeChild(emptyFoldersListEl.firstChild);
    }

    const visible = getVisibleEmptyCandidates();
    if (visible.length === 0) {
      const msg =
        emptyFoldersScanState === "running" ||
        emptyFoldersScanState === "paused" ||
        emptyFoldersScanState === "paused-auth"
          ? "Scanning folders live..."
          : emptyFoldersCandidates.length > 0
          ? "No topmost empty folders match the current filter."
          : "No empty folders found.";
      emptyFoldersListEl.appendChild(createEl(doc, "div", { className: "ppd-empty", textContent: msg }));
      syncEmptyFoldersActionButtons();
      return;
    }

    const frag = doc.createDocumentFragment();
    for (const cand of visible) {
      const checked = emptyFoldersSelectedIds.has(cand.id);
      const cb = createEl(doc, "input", {
        type: "checkbox",
        checked,
        onChange: () => {
          if (cb.checked) {
            emptyFoldersSelectedIds.add(cand.id);
          } else {
            emptyFoldersSelectedIds.delete(cand.id);
          }
          row.classList.toggle("selected", Boolean(cb.checked));
          syncEmptyFoldersActionButtons();
        },
      });
      const detailText =
        cand.emptyKind === "subtree"
          ? `empty tree: ${cand.emptySubfolderCount} subfolder${cand.emptySubfolderCount === 1 ? "" : "s"}`
          : "0 items";
      const protectBtn = createEl(doc, "button", {
        className: "ppd-btn ppd-btn-sm",
        type: "button",
        textContent: "Protect",
        onClick: () => onProtectEmptyFolder(cand.path),
      });
      const row = createEl(
        doc,
        "div",
        { className: `ppd-empty-row${checked ? " selected" : ""}` },
        [
          cb,
          createEl(doc, "div", { className: "ppd-empty-row-main" }, [
            createEl(doc, "div", { className: "ppd-empty-path", textContent: cand.path }),
            createEl(doc, "div", { className: "ppd-empty-meta", textContent: detailText }),
          ]),
          protectBtn,
        ]
      );
      frag.appendChild(row);
    }
    emptyFoldersListEl.appendChild(frag);
    syncEmptyFoldersActionButtons();
  }

  function openEmptyFoldersModal() {
    emptyFoldersOverlay.classList.add("open");
    renderEmptyFoldersList();
  }

  function closeEmptyFoldersModal() {
    emptyFoldersOverlay.classList.remove("open");
  }

  function setEmptyFoldersState(state) {
    emptyFoldersScanState = state || "idle";
    const running = emptyFoldersScanState === "running";
    const paused = emptyFoldersScanState === "paused" || emptyFoldersScanState === "paused-auth";
    const active = running || paused;

    emptyFoldersPauseBtn.disabled = !running;
    emptyFoldersResumeBtn.disabled = !paused;
    emptyFoldersCancelBtn.disabled = !active;
    syncCheckEmptyFoldersBtnState();
    syncEmptyFoldersActionButtons();
  }

  function setEmptyFoldersProgress({ foldersChecked = 0, emptyFound = 0, statusNote = "" } = {}) {
    const suffix = statusNote ? ` • ${statusNote}` : "";
    emptyFoldersProgressText.textContent = `Folders checked: ${foldersChecked} • Empty found: ${emptyFound}${suffix}`;
  }

  function setEmptyFoldersCandidates(candidates = [], { preserveSelection = true } = {}) {
    emptyFoldersCandidates = Array.isArray(candidates) ? candidates.slice() : [];
    const validIds = new Set(emptyFoldersCandidates.map((c) => c.id));
    if (!preserveSelection) {
      emptyFoldersSelectedIds.clear();
    } else {
      for (const id of Array.from(emptyFoldersSelectedIds)) {
        if (!validIds.has(id)) emptyFoldersSelectedIds.delete(id);
      }
    }
    renderEmptyFoldersList();
  }

  const closeModal = () => {
    closePreviewModal();
    closeEmptyFoldersModal();
    backdrop.classList.remove("open");
  };
  const openModal = () => backdrop.classList.add("open");

  const closeBtn = createEl(doc, "button", {
    className: "ppd-close",
    type: "button",
    title: "Close",
    textContent: "×",
    onClick: closeModal,
  });

  const modal = createEl(doc, "div", { className: "ppd-modal" }, [
    createEl(doc, "div", { className: "ppd-header" }, [
      createEl(doc, "div", { className: "ppd-title-wrap" }, [
        createEl(doc, "h2", { className: "ppd-title", textContent: "PikPak Smart Dedupe v2.4" }),
        cachedBadge,
        recoverableBadge,
        selectedBadge,
      ]),
      closeBtn,
    ]),
    createEl(doc, "div", { className: "ppd-body" }, [
      authBanner,
      statusLine,
      createEl(doc, "div", { className: "ppd-card" }, [
        createEl(doc, "div", { className: "ppd-card-header" }, [
          createEl(doc, "h3", { className: "ppd-card-title", textContent: "Scan & IndexedDB Cache" }),
          toggleScanBtn,
        ]),
        scanBody,
      ]),
      createEl(doc, "div", { className: "ppd-card" }, [
        createEl(doc, "div", { className: "ppd-card-header" }, [
          createEl(doc, "h3", { className: "ppd-card-title", textContent: "Duplicate Review & Filters" }),
          tabsRow,
        ]),
        createEl(doc, "div", { className: "ppd-row" }, [
          createEl(doc, "div", { className: "ppd-field" }, [
            createEl(doc, "label", { className: "ppd-label", textContent: "Preset" }),
            presetSelect,
          ]),
          createEl(doc, "div", { className: "ppd-field" }, [
            createEl(doc, "label", { className: "ppd-label", textContent: "Keyword" }),
            keywordInput,
          ]),
          createEl(doc, "div", { className: "ppd-field" }, [
            createEl(doc, "label", { className: "ppd-label", textContent: "Min Size (MB)" }),
            minSizeInput,
          ]),
          createEl(doc, "div", { className: "ppd-field" }, [
            createEl(doc, "label", { className: "ppd-label", textContent: "Folder Filter" }),
            folderFilterInput,
          ]),
          createEl(doc, "div", { className: "ppd-field" }, [
            createEl(doc, "label", { className: "ppd-label", textContent: "Per-Group Sort" }),
            sortSelect,
          ]),
        ]),
        createEl(doc, "div", { className: "ppd-row" }, [
          keepRuleSelect,
          preferredFolderInput,
          autoSelectExactBtn,
          autoSelectExactPageBtn,
          autoSelectTabBtn,
          selectByFolderBtn,
          invertSelBtn,
          clearSelBtn,
        ]),
        createEl(doc, "div", { className: "ppd-row" }, [
          quarantineBtn,
          trashBtn,
          trashEmptyFoldersToggle,
          undoMoveBtn,
          downloadReceiptBtn,
          autoDownloadReceiptToggle,
          pauseActionBtn,
          cancelActionBtn,
          toggleProtectedBtn,
          toggleDismissedBtn,
        ]),
        protectedPanel,
        dismissedPanel,
        folderSensitivityBar,
        dhashBar,
      ]),
      groupsContainer,
    ]),
    emptyFoldersOverlay,
    confirmOverlay,
    previewOverlay,
  ]);

  const backdrop = createEl(
    doc,
    "div",
    {
      className: "ppd-backdrop",
      onClick: (ev) => {
        if (ev.target === backdrop) closeModal();
      },
    },
    [modal]
  );

  const launcher = createEl(doc, "button", {
    id: "ppd-v2-launcher",
    className: "ppd-launcher",
    type: "button",
    textContent: "PikPak Dedupe",
    onClick: openModal,
  });

  shadow.appendChild(launcher);
  shadow.appendChild(backdrop);

  function mount(parent = doc.body) {
    if (parent && !host.isConnected) {
      parent.appendChild(host);
    }
  }

  function setStatus(text) {
    statusLine.textContent = text;
  }

  function setProgress({ foldersScanned = 0, foldersQueued = 0, filesFound = 0 } = {}) {
    statFolders.textContent = String(foldersScanned);
    statQueued.textContent = String(foldersQueued);
    statFiles.textContent = String(filesFound);
  }

  function setScanState(state) {
    const running = state === "running";
    const paused = state === "paused" || state === "paused-auth";
    const active = running || paused;
    isScanCurrentlyActive = active;

    startBtn.disabled = active;
    scopeSelect.disabled = active;
    concurrencySelect.disabled = active;
    delayInput.disabled = active;
    folderIdInput.disabled = active || scopeSelect.value === "full";

    pauseBtn.disabled = !running;
    resumeBtn.disabled = !paused;
    cancelBtn.disabled = !active;
    syncCheckEmptyFoldersBtnState();
  }

  function setActionRunning(running, { paused = false } = {}) {
    isActionCurrentlyRunning = Boolean(running);
    isActionCurrentlyPaused = Boolean(running && paused);
    cancelActionBtn.disabled = !isActionCurrentlyRunning;
    pauseActionBtn.disabled = !isActionCurrentlyRunning;
    pauseActionBtn.textContent = isActionCurrentlyPaused ? "Resume Action" : "Pause Action";
    batchExactBBtn.disabled = isActionCurrentlyRunning || batchExactBEligibleCount <= 0;
    if (isActionCurrentlyRunning) {
      quarantineBtn.disabled = true;
      trashBtn.disabled = true;
      undoMoveBtn.disabled = true;
    }
    syncCheckEmptyFoldersBtnState();
    syncEmptyFoldersActionButtons();
  }

  function setBatchExactBCount(count = 0, { actionRunning = isActionCurrentlyRunning } = {}) {
    batchExactBEligibleCount = Math.max(0, Number(count) || 0);
    batchExactBBtn.textContent = `Batch 100% Folder B (${batchExactBEligibleCount})`;
    batchExactBBtn.disabled = Boolean(actionRunning) || batchExactBEligibleCount <= 0;
  }

  function showAuthPause(message) {
    authText.textContent =
      `Paused: ${message}. Refresh or interact with PikPak in another tab/window to renew session/captcha tokens, then click Retry.`;
    authBanner.classList.add("visible");
  }

  function hideAuthPause() {
    authBanner.classList.remove("visible");
  }

  function setCacheCount(count, lastScanMeta = null) {
    cachedBadge.textContent = `Cached: ${count} files`;
    const metaSuffix =
      lastScanMeta && lastScanMeta.updatedAt
        ? ` • Last scan: ${lastScanMeta.updatedAt} (${lastScanMeta.scope || "unknown"})`
        : "";
    cacheSummary.textContent = `IndexedDB cache: ${count} files${metaSuffix}`;
  }

  function setDetectedFolderId(id) {
    if (!folderIdInput.value && id) {
      folderIdInput.value = id;
    }
  }

  function setHashState(state) {
    const running = state === "running";
    const paused = state === "paused";
    const active = running || paused;
    hashStartBtn.disabled = active;
    hashPauseBtn.disabled = !running;
    hashResumeBtn.disabled = !paused;
    hashCancelBtn.disabled = !active;
  }

  function setHashProgress({
    state = "idle",
    totalEligible = 0,
    processed = 0,
    hashed = 0,
    cached = 0,
    skipped = 0,
    failed = 0,
  } = {}) {
    const pct =
      totalEligible > 0
        ? Math.min(100, Math.round((processed / totalEligible) * 100))
        : state === "completed"
        ? 100
        : 0;
    hashProgressFill.style.width = `${pct}%`;
    hashProgressText.textContent = `Visual dHash (${state}): ${processed}/${totalEligible} • Hashed: ${hashed} • Cached: ${cached} • Skipped: ${skipped} • Failed: ${failed}`;
  }

  function setTierCounts({
    all = 0,
    exact = 0,
    visual = 0,
    duration = 0,
    name = 0,
    folders = 0,
  } = {}) {
    tierTabs.all.textContent = `All (${all})`;
    tierTabs.exact.textContent = `Exact T1 (${exact})`;
    tierTabs.visual.textContent = `Visual (dHash) (${visual})`;
    tierTabs.duration.textContent = `Duration T3 (${duration})`;
    tierTabs.name.textContent = `Name T4 (${name})`;
    tierTabs.folders.textContent = `Folders (${folders})`;
    statGroups.textContent = String(all);
  }

  function setRecoverableSummary(bytes = 0) {
    recoverableBadge.textContent = `Recoverable: ${formatByteSize(bytes)}`;
  }

  function setProtectedFolders(folders = []) {
    const list = Array.isArray(folders) ? folders : [];
    toggleProtectedBtn.textContent = `Protected Folders (${list.length})`;
    while (protectedChips.firstChild) {
      protectedChips.removeChild(protectedChips.firstChild);
    }
    if (list.length === 0) {
      protectedChips.appendChild(
        createEl(doc, "span", {
          className: "ppd-label",
          textContent: "No protected folders configured yet. Files in protected folders are never auto-selected.",
        })
      );
      return;
    }
    for (const prefix of list) {
      const removeBtn = createEl(doc, "button", {
        className: "ppd-chip-remove",
        type: "button",
        title: `Remove ${prefix}`,
        textContent: "×",
        onClick: () => onRemoveProtectedFolder(prefix),
      });
      protectedChips.appendChild(
        createEl(doc, "span", { className: "ppd-chip" }, [prefix, removeBtn])
      );
    }
  }

  function setDismissedGroups(entries = []) {
    const list = Array.isArray(entries) ? entries : [];
    toggleDismissedBtn.textContent = `Dismissed (${list.length})`;
    restoreAllDismissedBtn.disabled = list.length === 0;
    while (dismissedList.firstChild) {
      dismissedList.removeChild(dismissedList.firstChild);
    }
    if (list.length === 0) {
      dismissedList.appendChild(
        createEl(doc, "span", {
          className: "ppd-label",
          textContent:
            "No dismissed groups yet. Click 'Not a Duplicate' on any group card to hide false positives.",
        })
      );
      return;
    }
    for (const entry of list) {
      const tier = typeof entry.tier === "string" ? entry.tier.toLowerCase() : "unknown";
      const tierBadgeClass =
        tier === "exact"
          ? "ppd-tier-badge ppd-tier-exact"
          : tier === "visual"
          ? "ppd-tier-badge ppd-tier-visual"
          : tier === "duration"
          ? "ppd-tier-badge ppd-tier-duration"
          : tier === "folders"
          ? "ppd-tier-badge ppd-tier-folders"
          : "ppd-tier-badge ppd-tier-name";

      const infoChildren = [
        createEl(doc, "span", {
          className: tierBadgeClass,
          textContent: tier.toUpperCase(),
        }),
        createEl(doc, "span", {
          className: "ppd-dismissed-label",
          textContent: entry.label || entry.key,
        }),
      ];
      if (entry.dismissedAt) {
        infoChildren.push(
          createEl(doc, "span", {
            className: "ppd-dismissed-date",
            textContent: formatShortDate(entry.dismissedAt),
          })
        );
      }

      const restoreBtn = createEl(doc, "button", {
        className: "ppd-btn ppd-btn-sm",
        type: "button",
        textContent: "Restore",
        onClick: () => onRestoreDismissedGroup(entry.key),
      });

      dismissedList.appendChild(
        createEl(doc, "div", { className: "ppd-dismissed-row" }, [
          createEl(doc, "div", { className: "ppd-dismissed-info" }, infoChildren),
          restoreBtn,
        ])
      );
    }
  }

  function setSelectionSummary({ selectedCount = 0, totalBytes = 0, actionRunning = false } = {}) {
    const count = Number(selectedCount) || 0;
    const bytes = Number(totalBytes) || 0;
    const disabled = Boolean(actionRunning) || count <= 0;
    selectedBadge.textContent = `Selected: ${count} (${formatByteSize(bytes)})`;
    quarantineBtn.disabled = disabled;
    trashBtn.disabled = disabled;
    quarantineBtn.textContent =
      count > 0
        ? `Quarantine (${count} • ${formatByteSize(bytes)})`
        : "Quarantine (_Duplicates_Review)";
    trashBtn.textContent = count > 0 ? `Move to Trash (${count})` : "Move to Trash";
  }

  function setLatestReceipt(receipt, { actionRunning = false } = {}) {
    const items = receipt && Array.isArray(receipt.items) ? receipt.items : [];
    const hasItems = items.length > 0;
    undoMoveBtn.disabled = Boolean(actionRunning) || !hasItems;
    downloadReceiptBtn.disabled = !hasItems;
    undoMoveBtn.textContent = hasItems
      ? `1-Click Undo Move (${items.length})`
      : "1-Click Undo Move";
  }

  function buildPaginationBar(win) {
    const prevBtn = createEl(doc, "button", {
      className: "ppd-btn ppd-btn-sm",
      type: "button",
      textContent: "← Prev",
      disabled: !win.hasPrev,
      onClick: () => onPageChange(win.page - 1),
    });
    const nextBtn = createEl(doc, "button", {
      className: "ppd-btn ppd-btn-sm",
      type: "button",
      textContent: "Next →",
      disabled: !win.hasNext,
      onClick: () => onPageChange(win.page + 1),
    });
    const startNum = win.totalItems === 0 ? 0 : win.startIndex + 1;
    const info = createEl(doc, "span", {
      className: "ppd-page-info",
      textContent: `Page ${win.page} / ${win.totalPages} (showing ${startNum}–${win.endIndex} of ${win.totalItems})`,
    });
    return createEl(doc, "div", { className: "ppd-pagination" }, [prevBtn, info, nextBtn]);
  }

  function isFolderTrashDisabled(folder, isProtectedFlag, quarantineFolderId, quarantinePrefix) {
    if (!folder || typeof folder !== "object") return true;
    if (isProtectedFlag) return true;
    const pid = typeof folder.parentId === "string" ? folder.parentId.trim() : "";
    if (!pid) return true;
    const normPath = normalizeFolderPath(folder.path);
    if (!normPath || normPath === "/") return true;
    if (quarantineFolderId && pid === quarantineFolderId) return true;
    if (quarantinePrefix && isPathProtected(normPath, [quarantinePrefix])) return true;
    return false;
  }

  function renderFolderCard(
    fg,
    protectedFolders,
    selectedSet,
    { quarantineFolderId = "", quarantineFolderName = "_Duplicates_Review" } = {}
  ) {
    const hasProtected = Array.isArray(protectedFolders) && protectedFolders.length > 0;
    const protA = hasProtected && isPathProtected(fg.folderA.path, protectedFolders);
    const protB = hasProtected && isPathProtected(fg.folderB.path, protectedFolders);
    const quarantinePrefix = normalizeProtectedFolderPrefix(quarantineFolderName);
    const jaccardPct = Math.round((Number(fg.jaccard) || 0) * 100);
    const containmentPct = Math.round((Number(fg.containment) || 0) * 100);
    const sharedA = fg.sharedFilesA || [];
    const sharedB = fg.sharedFilesB || [];

    let selectedInA = 0;
    for (let i = 0; i < sharedA.length; i += 1) {
      if (selectedSet.has(sharedA[i].id)) selectedInA += 1;
    }
    let selectableInA = 0;
    if (!hasProtected) {
      selectableInA = sharedA.length;
    } else if (protA) {
      selectableInA = 0;
    } else {
      for (let i = 0; i < sharedA.length; i += 1) {
        if (!isPathProtected(sharedA[i], protectedFolders)) selectableInA += 1;
      }
    }

    let selectedInB = 0;
    for (let i = 0; i < sharedB.length; i += 1) {
      if (selectedSet.has(sharedB[i].id)) selectedInB += 1;
    }
    let selectableInB = 0;
    if (!hasProtected) {
      selectableInB = sharedB.length;
    } else if (protB) {
      selectableInB = 0;
    } else {
      for (let i = 0; i < sharedB.length; i += 1) {
        if (!isPathProtected(sharedB[i], protectedFolders)) selectableInB += 1;
      }
    }

    const totalSelectedInPair = selectedInA + selectedInB;

    const headerLeft = createEl(doc, "div", { className: "ppd-group-title" }, [
      createEl(doc, "span", {
        className: "ppd-tier-badge ppd-tier-folders",
        textContent: "FOLDERS",
      }),
      createEl(doc, "span", {
        textContent: `${fg.sharedHashCount} shared file(s) • Jaccard ${jaccardPct}% • Containment ${containmentPct}%`,
      }),
    ]);

    const dismissFolderBtn = createEl(doc, "button", {
      className: "ppd-btn ppd-btn-sm",
      type: "button",
      title: "Mark this folder pair as Not a Duplicate",
      textContent: "Not a Duplicate",
      onClick: () => onDismissGroup(fg),
    });

    const headerRight = createEl(doc, "div", { className: "ppd-group-header-right" }, [
      createEl(doc, "span", {
        className: "ppd-group-meta",
        textContent: `Recoverable: ${formatByteSize(fg.recoverableBytes)}${totalSelectedInPair > 0 ? ` • ${totalSelectedInPair} selected` : ""}`,
      }),
      dismissFolderBtn,
    ]);

    const folderATitle = createEl(doc, "div", { className: "ppd-row" }, [
      createEl(doc, "span", { className: "ppd-label", textContent: "Folder A (Reference)" }),
      protA ? createEl(doc, "span", { className: "ppd-protected-badge", textContent: "PROTECTED" }) : null,
    ]);
    const folderBTitle = createEl(doc, "div", { className: "ppd-row" }, [
      createEl(doc, "span", { className: "ppd-label", textContent: "Folder B (Overlap Copy)" }),
      protB ? createEl(doc, "span", { className: "ppd-protected-badge", textContent: "PROTECTED" }) : null,
    ]);

    const folderABox = createEl(doc, "div", { className: "ppd-folder-box" }, [
      folderATitle,
      createEl(doc, "div", { className: "ppd-folder-path", textContent: fg.folderA.path }),
      createEl(doc, "div", {
        className: "ppd-group-meta",
        textContent: `${fg.folderA.fileCount} files (${fg.folderA.uniqueHashCount} unique hashes) • ${formatByteSize(fg.folderA.totalBytes)}`,
      }),
    ]);

    const folderBBox = createEl(doc, "div", { className: "ppd-folder-box" }, [
      folderBTitle,
      createEl(doc, "div", { className: "ppd-folder-path", textContent: fg.folderB.path }),
      createEl(doc, "div", {
        className: "ppd-group-meta",
        textContent: `${fg.folderB.fileCount} files (${fg.folderB.uniqueHashCount} unique hashes) • ${formatByteSize(fg.folderB.totalBytes)}`,
      }),
    ]);

    const sampleNames = sharedB
      .slice(0, 5)
      .map((f) => f.name)
      .join(", ");
    const remaining = Math.max(0, sharedB.length - 5);
    const sampleText = sampleNames
      ? `Shared copies in Folder B: ${sampleNames}${remaining > 0 ? ` (+${remaining} more)` : ""}`
      : "";

    const selectABtn = createEl(doc, "button", {
      className: "ppd-btn ppd-btn-info ppd-btn-sm",
      type: "button",
      textContent: protA
        ? "Folder A Protected"
        : `Select shared copies in Folder A (${selectableInA})`,
      disabled: protA || selectableInA === 0,
      onClick: () => onSelectFolderOverlap(fg, "A"),
    });

    const selectBBtn = createEl(doc, "button", {
      className: "ppd-btn ppd-btn-info ppd-btn-sm",
      type: "button",
      textContent: protB
        ? "Folder B Protected"
        : `Select shared copies in Folder B (${selectableInB})`,
      disabled: protB || selectableInB === 0,
      onClick: () => onSelectFolderOverlap(fg, "B"),
    });

    const trashADisabled = isFolderTrashDisabled(
      fg.folderA,
      protA,
      quarantineFolderId,
      quarantinePrefix
    );
    const trashBDisabled = isFolderTrashDisabled(
      fg.folderB,
      protB,
      quarantineFolderId,
      quarantinePrefix
    );

    const trashABtn = createEl(doc, "button", {
      className: "ppd-btn ppd-btn-danger ppd-btn-sm",
      type: "button",
      textContent: "Trash Folder A",
      disabled: trashADisabled,
      onClick: () => onRequestTrashFolder(fg, "A"),
    });

    const trashBBtn = createEl(doc, "button", {
      className: "ppd-btn ppd-btn-danger ppd-btn-sm",
      type: "button",
      textContent: "Trash Folder B",
      disabled: trashBDisabled,
      onClick: () => onRequestTrashFolder(fg, "B"),
    });

    const mergeBtoAGuard = validateFolderMergeTargets(fg.folderB, fg.folderA, {
      protectedFolders,
      quarantineFolderId,
      quarantineFolderName,
    });
    const mergeAtoBGuard = validateFolderMergeTargets(fg.folderA, fg.folderB, {
      protectedFolders,
      quarantineFolderId,
      quarantineFolderName,
    });

    const mergeBtoABtn = createEl(doc, "button", {
      className: "ppd-btn ppd-btn-primary ppd-btn-sm",
      type: "button",
      textContent: "Merge B -> A",
      disabled: !mergeBtoAGuard.ok,
      title: mergeBtoAGuard.ok
        ? `Move unique direct files from ${fg.folderB.path} to ${fg.folderA.path} and quarantine shared duplicates`
        : mergeBtoAGuard.reason,
      onClick: () =>
        onRequestMergeFolders(fg, "B_TO_A", {
          trashEmptyFolders: Boolean(trashEmptyFoldersCheckbox.checked),
        }),
    });

    const mergeAtoBBtn = createEl(doc, "button", {
      className: "ppd-btn ppd-btn-primary ppd-btn-sm",
      type: "button",
      textContent: "Merge A -> B",
      disabled: !mergeAtoBGuard.ok,
      title: mergeAtoBGuard.ok
        ? `Move unique direct files from ${fg.folderA.path} to ${fg.folderB.path} and quarantine shared duplicates`
        : mergeAtoBGuard.reason,
      onClick: () =>
        onRequestMergeFolders(fg, "A_TO_B", {
          trashEmptyFolders: Boolean(trashEmptyFoldersCheckbox.checked),
        }),
    });

    const actionButtons = [
      mergeBtoABtn,
      mergeAtoBBtn,
      selectABtn,
      selectBBtn,
      trashABtn,
      trashBBtn,
    ];
    if (!protA && fg.folderA.path && fg.folderA.path !== "/") {
      actionButtons.push(
        createEl(doc, "button", {
          className: "ppd-btn ppd-btn-sm",
          type: "button",
          textContent: "Protect Folder A",
          onClick: () => onAddProtectedFolder(fg.folderA.path),
        })
      );
    }
    if (!protB && fg.folderB.path && fg.folderB.path !== "/") {
      actionButtons.push(
        createEl(doc, "button", {
          className: "ppd-btn ppd-btn-sm",
          type: "button",
          textContent: "Protect Folder B",
          onClick: () => onAddProtectedFolder(fg.folderB.path),
        })
      );
    }

    return createEl(doc, "div", { className: "ppd-group-card" }, [
      createEl(doc, "div", { className: "ppd-group-header" }, [headerLeft, headerRight]),
      createEl(doc, "div", { className: "ppd-folder-card-body" }, [
        createEl(doc, "div", { className: "ppd-folder-pair" }, [folderABox, folderBBox]),
        sampleText ? createEl(doc, "div", { className: "ppd-folder-samples", textContent: sampleText }) : null,
        createEl(doc, "div", { className: "ppd-row" }, actionButtons),
      ]),
    ]);
  }

  function renderGroups({
    groups = [],
    folderGroups = [],
    tier = activeTier,
    page = 1,
    pageSize = DEFAULT_GROUP_PAGE_SIZE,
    totalCachedFiles = 0,
    totalAllGroups = 0,
    protectedFolders = [],
    quarantineFolderId = "",
    quarantineFolderName = "_Duplicates_Review",
    selectedSet = new Set(),
    offendingGroupKeys = [],
    sortItemsFn = (items) => items,
  } = {}) {
    while (groupsContainer.firstChild) {
      groupsContainer.removeChild(groupsContainer.firstChild);
    }

    const isFolderTab = tier === "folders";
    const sourceList = isFolderTab ? folderGroups || [] : groups || [];

    if (!sourceList || sourceList.length === 0) {
      let emptyMsg = "No duplicate groups match the current tab and filters. Try clearing filters or switching presets.";
      if (totalCachedFiles === 0) {
        emptyMsg = "No cached files yet. Run a scan or import a cached JSON file.";
      } else if (isFolderTab) {
        emptyMsg =
          "No overlapping duplicate folders found at the current preset threshold (folders need at least 2 hashed files and cannot be parent/subfolder pairs).";
      } else if (totalAllGroups === 0) {
        emptyMsg = `No duplicate groups found across ${totalCachedFiles} cached file(s).`;
      }

      groupsContainer.appendChild(
        createEl(doc, "div", {
          className: "ppd-empty",
          textContent: emptyMsg,
        })
      );
      return;
    }

    const win = sliceGroupWindow(sourceList, { page, pageSize });
    const frag = doc.createDocumentFragment();

    if (win.totalPages > 1) {
      frag.appendChild(buildPaginationBar(win));
    }

    if (isFolderTab) {
      for (const fg of win.items) {
        frag.appendChild(
          renderFolderCard(fg, protectedFolders, selectedSet, {
            quarantineFolderId,
            quarantineFolderName,
          })
        );
      }
    } else {
      const offendingSet = new Set(offendingGroupKeys || []);
      for (const group of win.items) {
        const isLocked = offendingSet.has(group.key);
        const tierBadgeClass =
          group.tier === "exact"
            ? "ppd-tier-badge ppd-tier-exact"
            : group.tier === "visual"
            ? "ppd-tier-badge ppd-tier-visual"
            : group.tier === "duration"
            ? "ppd-tier-badge ppd-tier-duration"
            : "ppd-tier-badge ppd-tier-name";

        const headerLeft = createEl(doc, "div", { className: "ppd-group-title" }, [
          createEl(doc, "span", {
            className: tierBadgeClass,
            textContent: group.tier.toUpperCase(),
          }),
          createEl(doc, "span", { textContent: group.label }),
        ]);

        if (isLocked) {
          headerLeft.appendChild(
            createEl(doc, "span", {
              className: "ppd-lock-badge",
              textContent: "ALL COPIES SELECTED (BLOCKED)",
            })
          );
        }

        const dismissGroupBtn = createEl(doc, "button", {
          className: "ppd-btn ppd-btn-sm",
          type: "button",
          title: "Mark this group as Not a Duplicate",
          textContent: "Not a Duplicate",
          onClick: () => onDismissGroup(group),
        });

        const headerRight = createEl(doc, "div", { className: "ppd-group-header-right" }, [
          createEl(doc, "span", {
            className: "ppd-group-meta",
            textContent: `${group.count} items • Recoverable: ${formatByteSize(group.recoverableBytes)}`,
          }),
          dismissGroupBtn,
        ]);

        const card = createEl(
          doc,
          "div",
          { className: `ppd-group-card${isLocked ? " locked-error" : ""}` },
          [createEl(doc, "div", { className: "ppd-group-header" }, [headerLeft, headerRight])]
        );

        const orderedItems = sortItemsFn(group.items);
        for (const item of orderedItems) {
          const itemProtected = isPathProtected(item, protectedFolders);
          const checked = !itemProtected && selectedSet.has(item.id);
          const checkbox = createEl(doc, "input", {
            type: "checkbox",
            checked,
            disabled: itemProtected,
            title: itemProtected
              ? "Protected folder — remove from Protected Folders to select"
              : "Select file",
            onChange: () => onToggleItem(item.id, checkbox.checked),
          });

          let thumbNode;
          if (typeof item.thumbnail_link === "string" && item.thumbnail_link.startsWith("https://")) {
            thumbNode = createEl(doc, "img", {
              className: "ppd-thumb",
              src: item.thumbnail_link,
              alt: "",
              title: "Quick Preview",
              loading: "lazy",
              onClick: () => onPreviewItem(item),
            });
          } else {
            thumbNode = createEl(doc, "div", {
              className: "ppd-thumb-placeholder",
              title: "Quick Preview",
              textContent: item.file_extension ? item.file_extension.toUpperCase() : "FILE",
              onClick: () => onPreviewItem(item),
            });
          }

          const resText =
            item.width && item.height ? `${item.width}x${item.height}` : "--";
          const shortHash = item.hash ? item.hash.slice(0, 10) : "no-hash";

          const metaChildren = [
            createEl(doc, "span", { textContent: formatByteSize(item.size) }),
            createEl(doc, "span", { textContent: `Dur: ${formatDurationLabel(item.duration)}` }),
            createEl(doc, "span", { textContent: `Res: ${resText}` }),
            createEl(doc, "span", { textContent: `Created: ${formatShortDate(item.created_time)}` }),
            createEl(doc, "span", { textContent: `Hash: ${shortHash}` }),
          ];
          if (item.dhash) {
            metaChildren.push(createEl(doc, "span", { textContent: `dHash: ${item.dhash.slice(0, 8)}` }));
          }

          const previewBtn = createEl(doc, "button", {
            className: "ppd-btn ppd-btn-sm",
            type: "button",
            textContent: "Preview",
            onClick: () => onPreviewItem(item),
          });

          const itemFolder = extractItemFolderPath(item);
          const actionsChildren = [previewBtn];
          if (!itemProtected && itemFolder && itemFolder !== "/") {
            actionsChildren.push(
              createEl(doc, "button", {
                className: "ppd-btn ppd-btn-sm",
                type: "button",
                title: `Protect ${itemFolder}`,
                textContent: "Protect Folder",
                onClick: () => onAddProtectedFolder(itemFolder),
              })
            );
          }

          const openLink = createEl(doc, "a", {
            className: "ppd-item-link",
            href: buildOpenFolderHref(appOrigin, item.parent_id),
            target: "_blank",
            rel: "noopener noreferrer",
            textContent: "Open Folder",
          });
          actionsChildren.push(openLink);

          const nameLineChildren = [
            createEl(doc, "div", { className: "ppd-item-name", title: item.name, textContent: item.name }),
          ];
          if (itemProtected) {
            nameLineChildren.push(
              createEl(doc, "span", { className: "ppd-protected-badge", textContent: "PROTECTED" })
            );
          }

          const row = createEl(
            doc,
            "div",
            {
              className: `ppd-item-row${checked ? " selected" : ""}${itemProtected ? " protected-row" : ""}`,
            },
            [
              checkbox,
              thumbNode,
              createEl(doc, "div", { className: "ppd-item-main" }, [
                createEl(doc, "div", { className: "ppd-item-name-line" }, nameLineChildren),
                createEl(doc, "div", { className: "ppd-item-path", title: item.path, textContent: item.path }),
                createEl(doc, "div", { className: "ppd-item-meta" }, metaChildren),
              ]),
              createEl(doc, "div", { className: "ppd-item-actions" }, actionsChildren),
            ]
          );
          card.appendChild(row);
        }

        frag.appendChild(card);
      }
    }

    if (win.totalPages > 1) {
      frag.appendChild(buildPaginationBar(win));
    }

    groupsContainer.appendChild(frag);
  }

  return {
    host,
    shadow,
    mount,
    openModal,
    closeModal,
    setStatus,
    setProgress,
    setScanState,
    setHashState,
    setHashProgress,
    setActionRunning,
    setBatchExactBCount,
    showAuthPause,
    hideAuthPause,
    setCacheCount,
    setDetectedFolderId,
    setTierCounts,
    setRecoverableSummary,
    setProtectedFolders,
    setDismissedGroups,
    setSelectionSummary,
    setLatestReceipt,
    renderGroups,
    openConfirmModal,
    closeConfirmModal,
    openPreviewModal,
    setPreviewDetail,
    closePreviewModal,
    isAutoDownloadReceiptEnabled: () => Boolean(autoDownloadReceiptCheckbox.checked),
    setAutoDownloadReceiptEnabled: (val) => {
      autoDownloadReceiptCheckbox.checked = Boolean(val);
    },
    openEmptyFoldersModal,
    closeEmptyFoldersModal,
    setEmptyFoldersState,
    setEmptyFoldersProgress,
    setEmptyFoldersCandidates,
  };
}

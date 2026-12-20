// Styles live inside the Shadow DOM, so the website's CSS cannot reach them and ours
// cannot leak out (NFR). --accent comes from widget.color in the config.
export const styles = `
:host { all: initial; }
* { box-sizing: border-box; }
.root { position: fixed; bottom: 20px; z-index: 2147483000; font: 14px/1.4 system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif; color: #111827; }
.root.right { right: 20px; } .root.left { left: 20px; }
.launcher { width: 56px; height: 56px; border-radius: 50%; border: 0; background: var(--accent); color: #fff; cursor: pointer;
  box-shadow: 0 6px 20px rgba(17,24,39,.25); display: grid; place-items: center; }
.launcher { position: relative; }
.launcher svg { width: 26px; height: 26px; }
.badge { position: absolute; top: -2px; right: -2px; min-width: 20px; height: 20px; padding: 0 6px; border-radius: 10px;
  background: #dc2626; color: #fff; font-size: 12px; font-weight: 600; line-height: 20px; text-align: center;
  box-shadow: 0 0 0 2px #fff; box-sizing: border-box; }
.panel { width: 360px; height: 560px; max-height: calc(100vh - 40px); max-width: calc(100vw - 40px); background: #fff; border-radius: 12px;
  box-shadow: 0 12px 40px rgba(17,24,39,.22); display: flex; flex-direction: column; overflow: hidden; }
.header { background: var(--accent); color: #fff; padding: 12px 12px 12px 16px; display: flex; align-items: center; gap: 8px; }
.header .titles { flex: 1; min-width: 0; }
.header .title { font-weight: 600; font-size: 15px; }
.header .status { font-size: 12px; opacity: .85; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.header button { background: transparent; border: 0; color: #fff; cursor: pointer; font: inherit; font-size: 12px; padding: 4px 6px; border-radius: 6px; }
.header button:hover { background: rgba(255,255,255,.15); }
.header .x { font-size: 18px; line-height: 1; }
.body { flex: 1; overflow-y: auto; padding: 16px 12px; display: flex; flex-direction: column; gap: 8px; }
.spacer { flex: 1; }
.edited { font-size: 11px; opacity: 0.6; white-space: nowrap; }
.author { font-size: 11px; color: #6b7280; margin: 4px 0 -4px 2px; }
.bubble { max-width: 80%; padding: 8px 12px; border-radius: 12px; white-space: pre-wrap; word-wrap: break-word; }
.bubble.them { background: #f3f4f6; align-self: flex-start; border-bottom-left-radius: 4px; }
.bubble.me { background: var(--accent); color: #fff; align-self: flex-end; border-bottom-right-radius: 4px; }
.bubble.media { background: transparent; padding: 0; }
.bubble.media .thumb { margin-top: 0; box-shadow: 0 1px 3px rgba(17,24,39,.15); }
.pill { align-self: center; font-size: 12px; color: #4b5563; background: #f3f4f6; border-radius: 999px; padding: 4px 12px; text-align: center; }
.pill.accent { color: var(--accent); background: #eef2ff; }
.system { align-self: center; text-align: center; font-size: 12px; color: #6b7280; max-width: 85%; }
.file { display: inline-flex; gap: 4px; align-items: center; cursor: pointer; text-decoration: underline; background: none; border: 0; padding: 0; color: inherit; font: inherit; }
.thumb { display: block; max-width: 220px; max-height: 220px; border-radius: 8px; margin-top: 4px; cursor: pointer; }
.composer { border-top: 1px solid #e5e7eb; padding: 8px 8px 8px 12px; display: flex; gap: 6px; align-items: flex-end; }
.composer textarea { flex: 1; border: 0; outline: none; resize: none; font: inherit; max-height: 96px; padding: 6px 0; color: #111827; background: transparent; }
.icon { background: transparent; border: 0; cursor: pointer; color: #6b7280; padding: 6px; border-radius: 6px; }
.icon:hover { background: #f3f4f6; }
.send { background: var(--accent); color: #fff; border: 0; border-radius: 8px; padding: 7px 14px; font: inherit; font-weight: 600; cursor: pointer; }
.send:disabled { opacity: .5; cursor: default; }
.chip { font-size: 12px; background: #f3f4f6; border-radius: 6px; padding: 2px 6px; margin: 0 12px 6px; align-self: flex-start; }
.error { font-size: 12px; color: #b91c1c; padding: 0 12px 6px; }
.contact { display: flex; flex-direction: column; gap: 10px; flex: 1; }
.contact p { margin: 0; color: #374151; }
.contact label { display: flex; flex-direction: column; gap: 4px; font-size: 12px; color: #4b5563; }
.contact input { font: inherit; font-size: 14px; padding: 8px 10px; border: 1px solid #d1d5db; border-radius: 8px; color: #111827; }
.contact input:focus { outline: 2px solid var(--accent); outline-offset: -1px; border-color: transparent; }
.contact .send { align-self: flex-end; }
.contact .error { padding: 0; }
[hidden] { display: none !important; }
.footer { text-align: center; font-size: 11px; padding: 0 0 8px; }
.footer a { color: #9ca3af; }
.confirm { margin: auto 0; border: 1px solid #e5e7eb; border-radius: 10px; padding: 16px; }
.confirm .q { font-weight: 600; margin-bottom: 4px; }
.confirm .a { color: #4b5563; font-size: 13px; margin-bottom: 12px; }
.confirm .row { display: flex; gap: 8px; justify-content: flex-end; }
.confirm button { border-radius: 8px; padding: 7px 12px; font: inherit; cursor: pointer; }
.confirm .cancel { background: #fff; border: 1px solid #d1d5db; }
.confirm .danger { background: #dc2626; color: #fff; border: 0; font-weight: 600; }
`

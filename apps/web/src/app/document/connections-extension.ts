import { Extension } from "@tiptap/core";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import * as Y from "yjs";
import { absolutePositionToRelativePosition, relativePositionToAbsolutePosition, ySyncPluginKey } from "y-prosemirror";

export const ConnectionsPluginKey = new PluginKey("connectionsPlugin");

export const CONNECTION_DELETE_BYPASS = "connectionsDeleteBypass";

// Snapshot of each connection fragment's absolute position, taken right before a
// transaction is applied. Used to re-anchor connections whose underlying Y content
// item gets destroyed and recreated by y-prosemirror (e.g. a block type change),
// which is invisible to the doc's own content but breaks Y.RelativePosition lookups.
const CONNECTIONS_REANCHOR_META = "connectionsReanchorSnapshot";

interface ReanchorSnapshotEntry {
  fragIdx: number;
  fromAbs: number;
  toAbs: number;
}

export interface ConnectionsOptions {
  ydoc: Y.Doc | null;
  onActivateConnection: ((id: string | null) => void) | undefined;
  onWarnDelete: ((payload: { labels: string[]; proceed: () => void; cancel: () => void }) => void) | undefined;
  onCompleteConnection?: ((targetFragment: any) => void) | undefined;
  onStartConnection?: ((fromFragment: any) => void) | undefined;
}

export interface ConnectionsStorage {
  pendingConnectionFragment: {
    fromRel: any;
    toRel: any;
    fromAbs: number;
    toAbs: number;
    blockId: string;
  } | null;
  // True while the user is picking the FIRST endpoint of a connection by
  // clicking a block directly, rather than via a text selection. Mirrors
  // pendingConnectionFragment's role for the second endpoint.
  pickingFirstByClick: boolean;
  activeConnectionId: string | null;
  /** DOM node currently wearing `.connect-click-target` during click-picking. */
  hoverTargetEl?: HTMLElement | undefined;
}

/** Climb from `pos` to the nearest block-level ancestor (same block a plain
 * click should target), returning its node and the block's own [from, to). */
function resolveBlockAtPos(view: any, pos: number) {
  const $pos = view.state.doc.resolve(pos);
  let blockDepth = $pos.depth;
  while (blockDepth > 0 && !$pos.node(blockDepth).isBlock) blockDepth--;
  const blockNode = $pos.node(blockDepth);
  if (!blockNode || !blockNode.isBlock) return null;
  const from = $pos.before(blockDepth);
  const to = $pos.after(blockDepth);
  return { blockNode, from, to };
}

/** Build a connection fragment (Yjs relative position + blockId) for the
 * block at `pos`, or null if there's no y-prosemirror binding to anchor to. */
function captureBlockFragment(view: any, ydoc: Y.Doc, pos: number) {
  const block = resolveBlockAtPos(view, pos);
  if (!block) return null;
  const { blockNode, from, to } = block;

  const ySyncState = ySyncPluginKey.getState(view.state);
  if (!ySyncState?.binding?.mapping) return null;
  const mapping = ySyncState.binding.mapping;
  const type = ydoc.getXmlFragment('default');

  let blockId = "";
  view.state.doc.nodesBetween(from, to, (node: any) => {
    if (node.attrs.blockId) blockId = node.attrs.blockId;
  });
  void blockNode;

  const fromRel = absolutePositionToRelativePosition(from, type, mapping);
  const toRel = absolutePositionToRelativePosition(to, type, mapping);

  return {
    fromRel: Y.relativePositionToJSON(fromRel),
    toRel: Y.relativePositionToJSON(toRel),
    fromAbs: from,
    toAbs: to,
    blockId,
  };
}

export const ConnectionsExtension = Extension.create<ConnectionsOptions, ConnectionsStorage>({
  name: "connections",

  addOptions() {
    return {
      ydoc: null,
      onActivateConnection: undefined,
      onWarnDelete: undefined,
      onCompleteConnection: undefined,
      onStartConnection: undefined,
    };
  },

  addStorage() {
    return {
      pendingConnectionFragment: null,
      pickingFirstByClick: false,
      activeConnectionId: null,
    };
  },

  addProseMirrorPlugins() {
    // Capture extension context for use inside plain Plugin specs where `this` is different
    const ext = this;
    return [
      new Plugin({
        key: ConnectionsPluginKey,
        state: {
          init: () => ({ tick: 0 }),
          apply(tr, prev) {
            const meta = tr.getMeta(ConnectionsPluginKey);
            if (meta?.update) return { tick: prev.tick + 1 };
            return prev;
          }
        },
        filterTransaction(tr, state) {
            // Allow bypass (re-dispatch after user confirms) and non-doc changes
            if (tr.getMeta(CONNECTION_DELETE_BYPASS) || !tr.docChanged) return true;
            const ydoc = ext.options.ydoc;
            if (!ydoc || !ext.options.onWarnDelete) return true;

            // Resolve y-prosemirror mapping from current state
            let pmMapping: any = null;
            for (const plugin of state.plugins) {
              const s = plugin.getState(state);
              if (s?.binding?.mapping) { pmMapping = s.binding.mapping; break; }
            }
            if (!pmMapping) return true;

            const type = ydoc.getXmlFragment('default');
            const connectionsMap = ydoc.getMap<Y.Map<any>>('connections');

            // Snapshot every connection fragment's current absolute position while the
            // old Y content items (and thus their relative positions) are still resolvable.
            // If this transaction ends up recreating the underlying content (e.g. a block
            // type change), the post-transaction handler uses this snapshot, remapped
            // through tr.mapping, to re-derive a fresh, valid anchor instead of losing it.
            const snapshot = new Map<string, ReanchorSnapshotEntry[]>();
            connectionsMap.forEach((connMap, connectionId) => {
              const fragments = connMap.get('fragments') as Y.Array<any> | undefined;
              if (!fragments) return;
              const entries: ReanchorSnapshotEntry[] = [];
              fragments.toArray().forEach((frag, fragIdx) => {
                const fromRelJson = frag.fromRel ?? frag.from;
                const toRelJson = frag.toRel ?? frag.to;
                if (!fromRelJson || !toRelJson) return;
                try {
                  const fromRel = Y.createRelativePositionFromJSON(fromRelJson);
                  const toRel = Y.createRelativePositionFromJSON(toRelJson);
                  const fromAbs = relativePositionToAbsolutePosition(ydoc, type, fromRel, pmMapping);
                  const toAbs = relativePositionToAbsolutePosition(ydoc, type, toRel, pmMapping);
                  if (fromAbs !== null && toAbs !== null) entries.push({ fragIdx, fromAbs, toAbs });
                } catch { /* ignore, nothing to snapshot for this fragment */ }
              });
              if (entries.length > 0) snapshot.set(connectionId, entries);
            });
            tr.setMeta(CONNECTIONS_REANCHOR_META, snapshot);

            // Collect truly-deleted ranges from each step in this transaction.
            // Only ReplaceStep / ReplaceAroundStep can remove existing content.
            // AddMarkStep, RemoveMarkStep, etc. never shrink the document and must
            // not trigger the connection-delete warning (e.g. adding a comment mark).
            const deletedRanges: { from: number; to: number }[] = [];
            for (const step of (tr as any).steps) {
              const stepName: string = step.constructor?.name ?? "";
              // Skip anything that isn't a Replace-family step
              if (stepName !== "ReplaceStep" && stepName !== "ReplaceAroundStep") continue;
              const from = step.from as number | undefined;
              const to = step.to as number | undefined;
              if (typeof from !== 'number' || typeof to !== 'number' || to <= from) continue;
              // Only add as a deleted range when the replacement is strictly smaller
              // than the range it covers (i.e. content is actually removed, not just inserted).
              const insertedSize: number = step.slice?.content?.size ?? 0;
              if (to - from > insertedSize) {
                deletedRanges.push({ from, to });
              }
            }
            if (deletedRanges.length === 0) return true;

            // Find any connection whose fragment overlaps a deleted range
            const affectedLabels: string[] = [];
            const affectedIds: string[] = [];
            connectionsMap.forEach((connMap, connectionId) => {
              if (affectedIds.includes(connectionId)) return;
              const fragments = connMap.get('fragments') as Y.Array<any> | undefined;
              if (!fragments) return;
              for (const frag of fragments.toArray()) {
                const fromRelJson = frag.fromRel ?? frag.from;
                const toRelJson = frag.toRel ?? frag.to;
                if (!fromRelJson || !toRelJson) continue;
                try {
                  const fromRel = Y.createRelativePositionFromJSON(fromRelJson);
                  const toRel = Y.createRelativePositionFromJSON(toRelJson);
                  const fragFrom = relativePositionToAbsolutePosition(ydoc, type, fromRel, pmMapping);
                  const fragTo = relativePositionToAbsolutePosition(ydoc, type, toRel, pmMapping);
                  if (fragFrom === null || fragTo === null) continue;
                  const overlaps = deletedRanges.some(r => r.from < fragTo && r.to > fragFrom);
                  if (overlaps) {
                    affectedIds.push(connectionId);
                    const label = connMap.get('label') as string | undefined;
                    affectedLabels.push(label?.trim() || 'Untitled connection');
                    break;
                  }
                } catch { /* ignore */ }
              }
            });

            if (affectedIds.length === 0) return true;

            // Block the transaction and prompt the user
            const view = ext.editor.view;
            ext.options.onWarnDelete({
              labels: affectedLabels,
              proceed: () => {
                // Re-apply the same steps with bypass flag so filterTransaction lets it through
                const newTr = view.state.tr;
                for (const step of (tr as any).steps) {
                  try { newTr.step(step); } catch { /* step may not apply cleanly after delay */ }
                }
                newTr.setMeta(CONNECTION_DELETE_BYPASS, true);
                // Also remove the affected connections from Yjs
                ydoc.transact(() => {
                  for (const id of affectedIds) connectionsMap.delete(id);
                });
                view.dispatch(newTr);
              },
              cancel: () => {
                // Nothing to do — transaction was already blocked
              },
            });
            return false; // block the original transaction
          },
        props: {
          handleDOMEvents: {
            mousemove: (view, event) => {
              const tip = globalThis.document?.getElementById('conn-hover-tip');
              if (tip && tip.style.display !== 'none') {
                tip.style.left = (event.clientX + 14) + 'px';
                tip.style.top = (event.clientY - 28) + 'px';
              }

              // While picking either endpoint by click, highlight exactly the
              // block a click would target — a crosshair cursor alone doesn't
              // show which block boundary will register.
              const picking = ext.storage.pickingFirstByClick || !!ext.storage.pendingConnectionFragment;
              const prevTarget = ext.storage.hoverTargetEl as HTMLElement | undefined;
              if (!picking) {
                if (prevTarget) {
                  prevTarget.classList.remove('connect-click-target');
                  ext.storage.hoverTargetEl = undefined;
                }
                return false;
              }
              const coords = view.posAtCoords({ left: event.clientX, top: event.clientY });
              const block = coords ? resolveBlockAtPos(view, coords.pos) : null;
              const nextTarget = block ? (view.nodeDOM(block.from) as HTMLElement | null) : null;
              if (nextTarget !== prevTarget) {
                prevTarget?.classList.remove('connect-click-target');
                nextTarget?.classList.add('connect-click-target');
                ext.storage.hoverTargetEl = nextTarget ?? undefined;
              }
              return false;
            },
            mouseover: (_view, event) => {
              const target = event.target as HTMLElement;
              const highlight = target.closest<HTMLElement>('.connection-highlight[data-connection-id]');
              if (!highlight) return false;
              const connectionId = highlight.getAttribute('data-connection-id');
              if (!connectionId) return false;
              const ydoc = ext.options.ydoc;
              const label = ydoc?.getMap<Y.Map<any>>('connections').get(connectionId)?.get('label') as string | undefined;
              if (!label) return false;
              let tip = globalThis.document?.getElementById('conn-hover-tip') as HTMLDivElement | null;
              if (!tip) {
                tip = globalThis.document!.createElement('div');
                tip.id = 'conn-hover-tip';
                tip.style.cssText = 'position:fixed;z-index:9999;pointer-events:none;background:#1e1e2e;border:1px solid rgba(167,139,250,0.4);color:#e2e8f0;font-size:0.72rem;font-weight:500;padding:4px 9px;border-radius:6px;white-space:nowrap;box-shadow:0 4px 16px rgba(0,0,0,0.4);transition:opacity 0.1s;';
                globalThis.document!.body.appendChild(tip);
              }
              tip.textContent = label;
              tip.style.left = (event.clientX + 14) + 'px';
              tip.style.top = (event.clientY - 28) + 'px';
              tip.style.display = 'block';
              tip.style.opacity = '1';
              return false;
            },
            mouseout: (_view, event) => {
              const target = event.target as HTMLElement;
              if (!target.closest('.connection-highlight')) {
                const tip = globalThis.document?.getElementById('conn-hover-tip');
                if (tip) tip.style.display = 'none';
              }
              return false;
            },
          },
          handleClick: (view, pos, event) => {
            const ydoc = ext.options.ydoc;

            // Picking the FIRST endpoint by a plain click (no prior selection).
            if (ext.storage.pickingFirstByClick && ydoc && ext.options.onStartConnection) {
              const fragment = captureBlockFragment(view, ydoc, pos);
              if (fragment) {
                ext.storage.pickingFirstByClick = false;
                ext.storage.hoverTargetEl?.classList.remove('connect-click-target');
                ext.storage.hoverTargetEl = undefined;
                ext.options.onStartConnection(fragment);
                event.preventDefault();
                event.stopPropagation();
                return true;
              }
            }

            // Picking the SECOND endpoint — completes the connection.
            if (ext.storage.pendingConnectionFragment && ydoc && ext.options.onCompleteConnection) {
              const fragment = captureBlockFragment(view, ydoc, pos);
              if (fragment) {
                ext.storage.hoverTargetEl?.classList.remove('connect-click-target');
                ext.storage.hoverTargetEl = undefined;
                ext.options.onCompleteConnection(fragment);
                event.preventDefault();
                event.stopPropagation();
                return true;
              }
            }

            const target = event.target as HTMLElement;
            const highlight = target.closest<HTMLElement>('.connection-highlight[data-connection-id]');
            if (!highlight) return false;
            const connectionId = highlight.getAttribute('data-connection-id');
            if (connectionId) {
              ext.options.onActivateConnection?.(connectionId);
            }
            return false; // don't prevent default editor click behavior
          },
          decorations: (state) => {
            const ydoc = ext.options.ydoc;
            if (!ydoc) return DecorationSet.empty;
            
            const connectionsMap = ydoc.getMap<Y.Map<any>>('connections');
            const type = ydoc.getXmlFragment('default');
            
            const ySyncState = ySyncPluginKey.getState(state);
            if (!ySyncState || !ySyncState.binding) return DecorationSet.empty;
            const mapping = ySyncState.binding.mapping;

            const decs: Decoration[] = [];
            
            connectionsMap.forEach((connMap, connectionId) => {
              const fragments = connMap.get('fragments') as Y.Array<any>;
              if (!fragments) return;
              const isActive = connectionId === ext.storage.activeConnectionId;

              fragments.forEach(frag => {
                try {
                  // Rehydrate Y.RelativePosition from serialized JSON.
                  // captureSelectionAsFragment stores keys as fromRel/toRel.
                  const fromRelJson = frag.fromRel ?? frag.from;
                  const toRelJson = frag.toRel ?? frag.to;
                  if (!fromRelJson || !toRelJson) return;
                  const fromRel = Y.createRelativePositionFromJSON(fromRelJson);
                  const toRel = Y.createRelativePositionFromJSON(toRelJson);

                  const fromAbs = relativePositionToAbsolutePosition(ydoc, type, fromRel, mapping);
                  const toAbs = relativePositionToAbsolutePosition(ydoc, type, toRel, mapping);
                  if (fromAbs !== null && toAbs !== null) {
                    decs.push(Decoration.inline(fromAbs, toAbs, {
                      class: isActive ? 'connection-highlight active' : 'connection-highlight',
                      'data-connection-id': connectionId
                    }));
                  }
                } catch (e) {
                  // ignore invalid positions
                }
              });
            });

            if (ext.storage.pendingConnectionFragment) {
              const frag = ext.storage.pendingConnectionFragment;
              try {
                  const fromRel = Y.createRelativePositionFromJSON(frag.fromRel);
                  const toRel = Y.createRelativePositionFromJSON(frag.toRel);
                  const fromAbs = relativePositionToAbsolutePosition(ydoc, type, fromRel, mapping);
                  const toAbs = relativePositionToAbsolutePosition(ydoc, type, toRel, mapping);
                  if (fromAbs !== null && toAbs !== null) {
                    decs.push(Decoration.inline(fromAbs, toAbs, {
                      class: 'connection-highlight pending'
                    }));
                  }
              } catch (e) {}
            }

            return DecorationSet.create(state.doc, decs);
          }
        },
      })
    ];
  },

  onCreate() {
    const ydoc = this.options.ydoc;
    if (!ydoc) return;

    const connectionsMap = ydoc.getMap<Y.Map<any>>('connections');

    // Redraw decorations whenever connections change
    connectionsMap.observeDeep(() => {
      if (!this.editor.isDestroyed) {
        const view = this.editor.view;
        view.dispatch(view.state.tr.setMeta(ConnectionsPluginKey, { update: true }));
      }
    });

    // After every editor transaction, check if any connection fragments have been
    // fully deleted (fromAbs === toAbs after resolution). If so, auto-remove the
    // connection from Yjs and fire onActivateConnection(null) so the overlay clears.
    //
    // A fragment can also fail to resolve at all (fromAbs/toAbs === null) without the
    // content actually being deleted — this happens when y-prosemirror recreates a
    // node's underlying Y items (e.g. converting a paragraph to a code block, since a
    // Y.XmlElement's nodeName is immutable). In that case we recover the anchor using
    // the pre-transaction snapshot taken in filterTransaction, remapped through the
    // transaction's own step mapping, and re-derive a fresh relative position — rather
    // than treating the orphaned anchor as a deletion.
    this.editor.on('transaction', ({ transaction }) => {
      if (!transaction.docChanged || this.editor.isDestroyed) return;
      const type = ydoc.getXmlFragment('default');
      let mapping: any = null;
      for (const plugin of this.editor.state.plugins) {
        const s = plugin.getState(this.editor.state);
        if (s?.binding?.mapping) { mapping = s.binding.mapping; break; }
      }
      if (!mapping) return;

      const snapshot = transaction.getMeta(CONNECTIONS_REANCHOR_META) as
        Map<string, ReanchorSnapshotEntry[]> | undefined;

      const toDelete: string[] = [];
      const toReanchor: { connectionId: string; fragIdx: number; fromRelJson: any; toRelJson: any }[] = [];

      connectionsMap.forEach((connMap, connectionId) => {
        const fragments = connMap.get('fragments') as Y.Array<any> | undefined;
        if (!fragments) return;
        fragments.toArray().forEach((frag, fragIdx) => {
          const fromRelJson = frag.fromRel ?? frag.from;
          const toRelJson = frag.toRel ?? frag.to;
          if (!fromRelJson || !toRelJson) return;

          let fromAbs: number | null = null;
          let toAbs: number | null = null;
          try {
            const fromRel = Y.createRelativePositionFromJSON(fromRelJson);
            const toRel = Y.createRelativePositionFromJSON(toRelJson);
            fromAbs = relativePositionToAbsolutePosition(ydoc, type, fromRel, mapping);
            toAbs = relativePositionToAbsolutePosition(ydoc, type, toRel, mapping);
          } catch { /* fromAbs/toAbs stay null, handled by the reanchor fallback below */ }

          // Fragment text was entirely deleted when from and to collapse to the same position
          if (fromAbs !== null && toAbs !== null) {
            if (fromAbs >= toAbs) toDelete.push(connectionId);
            return;
          }

          // Resolution failed outright — try to recover using the pre-transaction snapshot.
          const before = snapshot?.get(connectionId)?.find(e => e.fragIdx === fragIdx);
          if (!before) { toDelete.push(connectionId); return; }
          const newFrom = transaction.mapping.map(before.fromAbs, -1);
          const newTo = transaction.mapping.map(before.toAbs, 1);
          if (newFrom >= newTo) { toDelete.push(connectionId); return; }
          try {
            const newFromRel = absolutePositionToRelativePosition(newFrom, type, mapping);
            const newToRel = absolutePositionToRelativePosition(newTo, type, mapping);
            toReanchor.push({
              connectionId,
              fragIdx,
              fromRelJson: Y.relativePositionToJSON(newFromRel),
              toRelJson: Y.relativePositionToJSON(newToRel),
            });
          } catch {
            toDelete.push(connectionId);
          }
        });
      });

      if (toReanchor.length > 0) {
        ydoc.transact(() => {
          for (const r of toReanchor) {
            const connMap = connectionsMap.get(r.connectionId);
            const fragments = connMap?.get('fragments') as Y.Array<any> | undefined;
            if (!fragments || r.fragIdx >= fragments.length) continue;
            const existing = fragments.get(r.fragIdx);
            fragments.delete(r.fragIdx, 1);
            fragments.insert(r.fragIdx, [{ ...existing, fromRel: r.fromRelJson, toRel: r.toRelJson }]);
          }
        });
      }

      if (toDelete.length > 0) {
        ydoc.transact(() => {
          for (const id of toDelete) connectionsMap.delete(id);
        });
        // Clear active connection if it was one of the deleted ones
        this.options.onActivateConnection?.(null);
        // Notify the UI so it can show a toast
        const count = toDelete.length;
        window.dispatchEvent(new CustomEvent('insync:connections-removed', {
          detail: { count, message: `${count} connection${count > 1 ? 's' : ''} removed — anchored text was deleted` }
        }));
      }
    });
  },

  onDestroy() {
    // Clean up the hover tooltip if still in DOM
    const tip = globalThis.document?.getElementById('conn-hover-tip');
    tip?.remove();
    (this.storage as ConnectionsStorage).hoverTargetEl?.classList.remove('connect-click-target');
  },
});

// Helper for UI to capture the selection relative position
export function captureSelectionAsFragment(editor: any, ydoc: Y.Doc) {
  const { from, to } = editor.state.selection;
  const type = ydoc.getXmlFragment('default');
  
  // Find blockId of the parent block
  let blockId = "";
  editor.state.doc.nodesBetween(from, to, (node: any) => {
    if (node.attrs.blockId) blockId = node.attrs.blockId;
  });

  // Find the ySync plugin state dynamically by looking for the binding mapping
  let ySyncState: any = null;
  for (const plugin of editor.state.plugins) {
    const state = plugin.getState(editor.state);
    if (state && state.binding && state.binding.mapping) {
      ySyncState = state;
      break;
    }
  }
  
  if (!ySyncState) {
    console.error("Could not find ySync state or binding");
    return null;
  }
  
  const mapping = ySyncState.binding.mapping;

  const fromRel = absolutePositionToRelativePosition(from, type, mapping);
  const toRel = absolutePositionToRelativePosition(to, type, mapping);

  return {
    fromRel: Y.relativePositionToJSON(fromRel),
    toRel: Y.relativePositionToJSON(toRel),
    fromAbs: from,
    toAbs: to,
    blockId
  };
}

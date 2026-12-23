import React, { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';
import { useApp } from '../../context/AppContext';
import type { ZaloMessage, ZaloReaction } from '../../types';
import { ConvAvatar } from './ZaloChatParts';

type Person = NonNullable<ZaloReaction['people']>[number];

// Zalo reaction codes (zca-js `Reactions`) to the emoji Zalo draws for them.
const REACTION_EMOJI: Record<string, string> = {
  '/-heart': '❤️', '/-strong': '👍', ':>': '😆', ':o': '😮', ':-((': '😭', ':-h': '😡', ':-*': '😘',
  ":')": '😂', '/-shit': '💩', '/-rose': '🌹', '/-break': '💔', '/-weak': '👎', ';xx': '😍', ';-/': '😕',
  ';-)': '😉', '/-fade': '🥀', '/-li': '☀️', '/-bd': '🎂', '/-bome': '💣', '/-ok': '👌', '/-v': '✌️',
  '/-thanks': '🙏', '/-punch': '👊', '/-share': '🔗', '_()_': '🙏', '/-no': '🙅', '/-bad': '👎',
  '/-loveu': '🥰', '--b': '😓', ':((': '😢', 'x-)': '😎', '8-)': '🤓', ';-d': '😁', 'b-)': '😎',
  ':--|': '😐', 'p-(': '😞', ':-bye': '👋', '|-)': '😴', ':wipe': '😅', ':-dig': '🤔', '&-(': '😧',
  ':handclap': '👏', '>-|': '😠', ':-f': '🪑', ':-l': '🪑', ':-r': '🪑', ';-x': '🤐', ':-o': '😲',
  ';-s': '😳', ';-a': '😨', ':-<': '☹️', ':))': '🤣', '$-)': '🤑', '/-beer': '🍺',
};

const emojiOf = (icon: string) => REACTION_EMOJI[icon] || icon;

/** Same person on several lists (photos of a group): one entry, taps added up. */
function addPeople(into: Person[], more: Person[]): Person[] {
  const byUid = new Map(into.map((p) => [p.uid, { ...p }]));
  for (const p of more) {
    const cur = byUid.get(p.uid);
    if (cur) cur.count += p.count;
    else byUid.set(p.uid, { ...p });
  }
  return Array.from(byUid.values());
}

/** One reaction chip for a photo group: the same icon on several photos adds up. */
export function mergeReactions(group: ZaloMessage[]): ZaloReaction[] {
  const byIcon = new Map<string, ZaloReaction>();
  for (const m of group) {
    for (const r of m.reactions || []) {
      const cur = byIcon.get(r.icon);
      if (cur) {
        cur.count += r.count;
        cur.mine = cur.mine || r.mine;
        cur.names = Array.from(new Set([...cur.names, ...r.names]));
        cur.people = addPeople(cur.people || [], r.people || []);
      } else {
        byIcon.set(r.icon, { ...r, names: [...r.names], people: [...(r.people || [])] });
      }
    }
  }
  return Array.from(byIcon.values()).sort((a, b) => b.count - a.count);
}

/** Who reacted with what: a tab per icon, then each person with their taps. */
const ReactionDetails: React.FC<{ reactions: ZaloReaction[]; onClose: () => void }> = ({ reactions, onClose }) => {
  const { t } = useApp();
  const tr = t.zaloChat.reactions;
  const [picked, setPicked] = useState('');
  // The icon being looked at may be taken back while the list is open
  const tab = reactions.some((r) => r.icon === picked) ? picked : '';
  useEffect(() => {
    const esc = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', esc);
    return () => window.removeEventListener('keydown', esc);
  }, [onClose]);

  const people = new Map<string, { person: Person; taps: { icon: string; count: number }[] }>();
  for (const r of reactions) {
    if (tab && r.icon !== tab) continue;
    for (const p of r.people || []) {
      const row = people.get(p.uid) || { person: p, taps: [] };
      row.taps.push({ icon: r.icon, count: p.count });
      people.set(p.uid, row);
    }
  }
  const tabs = [{ icon: '', count: reactions.reduce((n, r) => n + r.count, 0) }, ...reactions];

  return createPortal(
    <div className="fixed inset-0 z-[80] bg-black/50 flex items-center justify-center p-3" onPointerDown={(e) => e.target === e.currentTarget && onClose()}>
      <div role="dialog" aria-modal="true" aria-label={tr.title} className="w-full max-w-sm max-h-[70vh] flex flex-col rounded-xl bg-white dark:bg-slate-900 shadow-2xl">
        <div className="flex items-center justify-between px-4 pt-3 pb-2">
          <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-50">{tr.title}</h3>
          <button type="button" onClick={onClose} aria-label={tr.close} className="p-1 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 cursor-pointer">
            <X className="w-4 h-4" />
          </button>
        </div>
        <div role="tablist" className="flex gap-1 px-3 overflow-x-auto shrink-0 border-b border-slate-200 dark:border-slate-700">
          {tabs.map((r) => (
            <button
              key={r.icon || 'all'}
              type="button"
              role="tab"
              aria-selected={tab === r.icon}
              onClick={() => setPicked(r.icon)}
              className={`px-2.5 py-1.5 text-xs whitespace-nowrap border-b-2 cursor-pointer ${
                tab === r.icon ? 'border-blue-600 text-blue-600 dark:text-blue-400 font-semibold' : 'border-transparent text-slate-500 dark:text-slate-400'
              }`}
            >
              {r.icon ? emojiOf(r.icon) : tr.all} {r.count}
            </button>
          ))}
        </div>
        <ul className="overflow-y-auto py-1">
          {Array.from(people.values()).map(({ person, taps }) => {
            const name = person.name || (person.mine ? t.zaloChat.you : tr.unknown);
            return (
              <li key={person.uid} className="flex items-center gap-2.5 px-4 py-2">
                <ConvAvatar src={person.avatar} name={name} />
                <span className="flex-1 min-w-0 truncate text-xs text-slate-800 dark:text-slate-100">
                  {name}
                  {person.mine && person.name && <span className="text-slate-400"> ({t.zaloChat.you})</span>}
                </span>
                <span className="flex items-center gap-2 text-xs text-slate-500 dark:text-slate-300">
                  {taps.map((x) => (
                    <span key={x.icon}>
                      {emojiOf(x.icon)} {x.count}
                    </span>
                  ))}
                </span>
              </li>
            );
          })}
        </ul>
      </div>
    </div>,
    document.body
  );
};

/** Zalo-style reaction chip under a message: up to 3 emoji, then the total. Click: who reacted. */
export const ReactionBar: React.FC<{ reactions?: ZaloReaction[]; isOut: boolean }> = ({ reactions, isOut }) => {
  const { t } = useApp();
  const [open, setOpen] = useState(false);
  if (!reactions || reactions.length === 0) return null;
  const total = reactions.reduce((n, r) => n + r.count, 0);
  return (
    <div className={`-mt-2 relative z-10 flex ${isOut ? 'justify-end pr-2' : 'justify-start pl-2'}`}>
      <button
        type="button"
        title={t.zaloChat.reactions.open}
        onClick={() => setOpen(true)}
        className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded-full bg-white dark:bg-slate-700 border border-slate-200 dark:border-slate-600 shadow-sm text-[11px] leading-none cursor-pointer hover:bg-slate-50 dark:hover:bg-slate-600"
      >
        {reactions.slice(0, 3).map((r) => (
          <span key={r.icon}>{emojiOf(r.icon)}</span>
        ))}
        {total > 1 && <span className="ml-0.5 text-slate-500 dark:text-slate-300 font-medium">{total}</span>}
      </button>
      {open && <ReactionDetails reactions={reactions} onClose={() => setOpen(false)} />}
    </div>
  );
};

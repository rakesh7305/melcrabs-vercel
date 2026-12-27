#!/usr/bin/env python3
"""Build the MELCRABS word lists.

  data/bank_source.txt     -> data/clues.csv     (words in the daily rotation)
  data/reserve_source.txt  -> data/reserve.csv   (waiting list; the server releases 12 a night when needed)
  also writes data/common_words.csv + data/difficulty.json, which the server uses to check
  and grade words uploaded from the admin page.

Rules for every word:
- 3-7 letters, A-Z only (MAX_LEN keeps tiles on one row on phones)
- the first category a word appears in wins; reserve words already in the main bank are skipped
- drops words that unscramble to another very common word (LEMON/MELON); rarer
  alternates are recorded so the game can say 'real word, wrong category'
- estimates a starting difficulty tier (1 easy, 2 medium, 3 hard) from length,
  word frequency and letter rarity; the server re-tiers from real solve rates later

Needs: pip install wordfreq
Usage: python3 scripts/build_bank.py
"""
import csv, json, os, re
from wordfreq import top_n_list, zipf_frequency

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
D = lambda *p: os.path.join(ROOT, 'data', *p)
MIN_LEN, MAX_LEN = 3, 7
DROP_ZIPF = 3.6   # alternate anagram this common -> drop the word
ALT_ZIPF = 3.0    # alternate this common -> keep word, record alternate so the game can say 'real word, wrong category'
RARE = {c: i for i, c in enumerate('ETAOINSRHDLUCMFYWGPBVKXQJZ')}  # higher = rarer letter

common = {}
common_rows = []
for w in top_n_list('en', 80000):
    if w.isalpha() and w.isascii() and MIN_LEN <= len(w) <= MAX_LEN:
        z = zipf_frequency(w, 'en')
        if z >= ALT_ZIPF:
            common.setdefault(''.join(sorted(w.upper())), {})[w.upper()] = z
            common_rows.append((w.upper(), round(z, 2)))


def score(W):
    z = zipf_frequency(W.lower(), 'en')
    rarity = sum(RARE.get(c, 13) for c in W) / len(W)
    return 1.1 * len(W) + 0.9 * max(0, 6.5 - z) + 0.12 * rarity


def read(src, seen, keys):
    rows, dropped = [], []
    for line in open(src, encoding='utf-8'):
        line = line.strip()
        if not line or line.startswith('#'):
            continue
        m = re.match(r'^([A-Z][A-Z ]*):(.*)$', line)
        if not m:
            continue
        cat = m.group(1).strip()
        for w in m.group(2).split():
            W = w.upper()
            if not re.fullmatch(r'[A-Z]+', W) or not (MIN_LEN <= len(W) <= MAX_LEN) or W in seen or len(set(W)) == 1:
                continue
            k = ''.join(sorted(W))
            alts = {o: z for o, z in common.get(k, {}).items() if o != W}
            strong = [o for o, z in alts.items() if z >= DROP_ZIPF]
            if strong or k in keys:
                dropped.append(f'{W} ({cat}) ~ {",".join(sorted(strong)) or keys[k]}')
                continue
            seen.add(W); keys[k] = W
            rows.append([cat, W, score(W), ' '.join(sorted(alts))])
    return rows, dropped


def write(path, rows, t1, t2):
    with open(path, 'w', newline='') as f:
        wr = csv.writer(f)
        wr.writerow(['category', 'word', 'difficulty', 'alternates'])
        for cat, W, s, alts in rows:
            wr.writerow([cat, W, 1 if s < t1 else 2 if s < t2 else 3, alts])


seen, keys = set(), {}
main, dropped = read(D('bank_source.txt'), seen, keys)
scores = sorted(r[2] for r in main)
t1, t2 = scores[len(scores) // 3], scores[2 * len(scores) // 3]   # tier cut-offs come from the main bank
write(D('clues.csv'), main, t1, t2)
print(f'main bank: {len(main)} words in {len({r[0] for r in main})} categories -> data/clues.csv')
print(f'  dropped {len(dropped)} with a common alternate anagram, e.g.:', '; '.join(dropped[:8]))

if os.path.exists(D('reserve_source.txt')):
    reserve, rdropped = read(D('reserve_source.txt'), seen, keys)
    write(D('reserve.csv'), reserve, t1, t2)
    print(f'reserve: {len(reserve)} new words in {len({r[0] for r in reserve})} categories -> data/reserve.csv')

with open(D('common_words.csv'), 'w', newline='') as f:
    wr = csv.writer(f); wr.writerow(['word', 'zipf']); wr.writerows(common_rows)
with open(D('difficulty.json'), 'w') as f:
    json.dump({'t1': round(t1, 4), 't2': round(t2, 4), 'drop_zipf': DROP_ZIPF, 'alt_zipf': ALT_ZIPF,
               'min_len': MIN_LEN, 'max_len': MAX_LEN, 'rare_order': 'ETAOINSRHDLUCMFYWGPBVKXQJZ'}, f, indent=1)
print(f'common word list: {len(common_rows)} words -> data/common_words.csv')

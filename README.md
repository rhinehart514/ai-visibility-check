Check whether AI search (Gemini with Google Search today) names your brand, who it names instead, and which pages it cites.

# ai-visibility-check

A zero-dependency Node CLI. Give it your brand, your domain and the questions your buyers ask. For each question it asks Gemini with Google Search grounding turned on, then reports:

- whether the answer names your brand
- whether the answer cites a page on your domain
- which other brands the answer names
- which pages it cites when you're missing, which shows where you need to show up

A `footprint` subcommand checks the off-site signals AI search engines lean on: Wikidata, Hacker News, GitHub, review directories and whether your robots.txt blocks AI crawlers.

## Install

Needs Node 20 or newer. Nothing to install; run it straight from GitHub:

```sh
npx github:rhinehart514/ai-visibility-check --help
```

Or clone it and run `node bin/cli.mjs`.

## API key

The check needs a Gemini API key in the environment:

```sh
export GEMINI_API_KEY=...   # GOOGLE_GENERATIVE_AI_API_KEY also works
```

Get one at [aistudio.google.com/apikey](https://aistudio.google.com/apikey). Google Search grounding only works when the key's Google Cloud project has billing enabled. Without billing, Gemini answers with HTTP 429 and the CLI tells you so. The `footprint` subcommand needs no key.

## Usage

```sh
# Questions from a file, one per line (see prompts.example.txt)
npx github:rhinehart514/ai-visibility-check --brand "Acme" --domain acme.com --prompts prompts.txt

# Or inline, repeating --prompt
npx github:rhinehart514/ai-visibility-check --brand "Acme" --domain acme.com \
  --prompt "best invoicing tool for freelancers" \
  --prompt "alternatives to BigCo invoicing" \
  --competitor "BigCo" --runs 3

# Machine-readable output, with full answers, search queries and source URLs
npx github:rhinehart514/ai-visibility-check --brand "Acme" --domain acme.com --prompts prompts.txt --json > result.json

# Off-site footprint
npx github:rhinehart514/ai-visibility-check footprint --brand "Acme" --domain acme.com
```

| Flag | What it does |
| --- | --- |
| `--brand` | Brand name to look for. Repeat it for aliases (`--brand Acme --brand "Acme Inc"`). |
| `--domain` | Your site. A cited page on this domain counts as cited. |
| `--prompt` / `--prompts` | Questions to ask, inline (repeatable) or from a file. |
| `--competitor` | A competitor to track by name (repeatable). |
| `--runs` | Ask each question this many times. Default 1, use 3. |
| `--model` | Gemini model id, or a comma list to fall back through on 429/503. Default `gemini-3.8-flash,gemini-3.6-flash,gemini-3.5-flash`. |
| `--json` | JSON to stdout instead of tables. |
| `--slug site=slug` | footprint only: the slug for `alternativeto`, `saashub`, `g2` or `producthunt`. Otherwise one is guessed from the brand. |

Write prompts the way a buyer asks them, without your brand name in them. "Best X for Y" and "alternatives to Z" tell you far more than "what is Acme".

## Example output

This shows the format only. The brand, names, sources and numbers are placeholders, not real results.

```text
Acme (acme.com) on gemini-3.8-flash, 3 runs per prompt

Prompt                                Named  Cited  Others named
------------------------------------  -----  -----  -----------------------
best invoicing tool for freelancers   1/3    0/3    BigCo, OtherCo, ThirdCo
alternatives to BigCo invoicing       3/3    2/3    OtherCo

Named in 67% of answers, cited in 33%. 6 answered, 0 errors.

Others named (all answers)

Name     Answers
-------  -------
OtherCo  5
BigCo    3

Pages cited when Acme was missing

Source                Answers
--------------------  -------
review-site.example   2
forum.example         1
```

```text
Off-site footprint for Acme (acme.com)

Check           Status         Detail
--------------  -------------  ---------------------------------------------
Wikidata        missing        no item lists acme.com as official website
Hacker News     found          3 stories link acme.com, 1 Show HN
GitHub READMEs  found          2 repos mention acme.com in a README
GitHub repos    missing        -
alternativeto   live           https://alternativeto.net/software/acme/about/
g2              unknown (403)  https://www.g2.com/products/acme/reviews
robots.txt      ok             no AI search crawler blocked at /
```

## How "named" and "cited" are defined

- Named: any `--brand` value appears in the answer text (case-insensitive substring match). A brand that is also a common word will over-count; pass a more specific alias.
- Cited: at least one grounding source Gemini returned has your `--domain` in its title or resolved URL. Being cited without being named happens, and so does the reverse.
- Others named: every `--competitor` that appears in the answer, plus names the answer puts forward in bold or at the start of a list item. That second part is a heuristic, so check `--json` before you quote it.
- Pages cited when you were missing: grounding sources from answers that did not name you, counted once per answer. This is the list of pages to get onto.

## Caveats

- This checks one engine: Gemini with Google Search. ChatGPT, Claude, Perplexity and Google AI Overviews search differently and cite different sources, so a good score here does not carry over automatically.
- One run is noisy. The same question can name you once and skip you the next time. Use `--runs=3` and look at the rate, not a single answer.
- Results depend on the model, the day and the prompt wording. Compare runs made with the same prompts and model.
- `footprint` directory checks treat a 403 as unknown, not missing, because review sites often block bots. GitHub README search uses the `gh` CLI when it's logged in and is skipped otherwise.

## License

MIT

---

Built by [Jacob Rhinehart](https://www.jacobrhinehart.com/), a GTM engineer in Buffalo, NY. I help startups get found, cited and chosen by AI search — [work with me](https://www.jacobrhinehart.com/work).

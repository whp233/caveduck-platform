# Reconstructed `jsxComponents` prompt-assembly segment (template)

> Mechanism source: i614/b_3_guides_jsx-components.visible.txt ("How components get into the prompt":
> "The usage guide, props and example of each registered component go into the prompt sent to the AI,
> and they use tokens." + trigger modes Always/Keyword/Off).
> Component data source: i618/jsx_components_* (real compiled). Per-component prop signature parsed from
> the `function <Name>({...})` destructure of the real compiled source.
> This is the RECONSTRUCTED — not byte-exact — server-side rendering of the jsxComponents attention block.

## Per-component block shape (what the server feeds the model per registered component)

```text
[JSX COMPONENT: <TagName>]            <- function/export name; this is the tag the AI must emit
trigger: Always | keyword=[<comma list>] | Off
usage: <creator "Usage guide">          <- optional free text; empty => AI decides
props:
  <propName>: <type> = <literal default>
  ...
example: <Tag prop="x" count={3} />      <- literal-only sample the AI should imitate
```

> Props may only be passed as literals (double-quoted strings / JSON in braces).
> Functions/JSX/variables/expressions are dropped -> prop falls back to its default
> (i614 guide "Props"). Defaults themselves must be literals.

## Work `1b252484-1d49-4761-a2c0-3e7f75f2e176` (8 components, display_order 0..7)

### `DelboaTalk`  (compiled 25192 chars; imports: react)
```text
[JSX COMPONENT: DelboaTalk]
trigger: Always            # i618 jsx_meta_index.json trigger_mode=null -> author default = included every turn
usage: (empty)             # i618 compiled carries no usage string; author left default
props:
  currentUser: string = ""
  date: string = ""
  time: string = ""
  rooms: array = []
  contacts: array = []
  demo: boolean = false
example: <DelboaTalk currentUser="" date="" time="" rooms={[]} contacts={[]} demo={false} />
```

### `DelboaCommunity`  (compiled 26801 chars; imports: react)
```text
[JSX COMPONENT: DelboaCommunity]
trigger: Always            # i618 jsx_meta_index.json trigger_mode=null -> author default = included every turn
usage: (empty)             # i618 compiled carries no usage string; author left default
props:
  currentUser: string = ""
  date: string = ""
  time: string = ""
  posts: array = []
  demo: boolean = false
example: <DelboaCommunity currentUser="" date="" time="" posts={[]} demo={false} />
```

### `DelboaGram`  (compiled 21611 chars; imports: react)
```text
[JSX COMPONENT: DelboaGram]
trigger: Always            # i618 jsx_meta_index.json trigger_mode=null -> author default = included every turn
usage: (empty)             # i618 compiled carries no usage string; author left default
props:
  currentUser: string = ""
  date: string = ""
  time: string = ""
  feed: array = []
  demo: boolean = false
example: <DelboaGram currentUser="" date="" time="" feed={[]} demo={false} />
```

### `DelboaLive`  (compiled 22607 chars; imports: react)
```text
[JSX COMPONENT: DelboaLive]
trigger: Always            # i618 jsx_meta_index.json trigger_mode=null -> author default = included every turn
usage: (empty)             # i618 compiled carries no usage string; author left default
props:
  currentUser: string = ""
  date: string = ""
  time: string = ""
  streams: array = []
  demo: boolean = false
example: <DelboaLive currentUser="" date="" time="" streams={[]} demo={false} />
```

### `DelboaGuild`  (compiled 22281 chars; imports: react)
```text
[JSX COMPONENT: DelboaGuild]
trigger: Always            # i618 jsx_meta_index.json trigger_mode=null -> author default = included every turn
usage: (empty)             # i618 compiled carries no usage string; author left default
props:
  currentUser: string = ""
  date: string = ""
  time: string = ""
  quests: array = []
  demo: boolean = false
example: <DelboaGuild currentUser="" date="" time="" quests={[]} demo={false} />
```

### `DelboaSchedule`  (compiled 21898 chars; imports: react)
```text
[JSX COMPONENT: DelboaSchedule]
trigger: Always            # i618 jsx_meta_index.json trigger_mode=null -> author default = included every turn
usage: (empty)             # i618 compiled carries no usage string; author left default
props:
  date: string = ""
  time: string = ""
  demo: boolean = false
example: <DelboaSchedule date="" time="" demo={false} />
```

### `DelboaCalendar`  (compiled 22618 chars; imports: react)
```text
[JSX COMPONENT: DelboaCalendar]
trigger: Always            # i618 jsx_meta_index.json trigger_mode=null -> author default = included every turn
usage: (empty)             # i618 compiled carries no usage string; author left default
props:
  date: string = ""
  demo: boolean = false
example: <DelboaCalendar date="" demo={false} />
```

### `DelboaDevice`  (compiled 18635 chars; imports: react, DelboaTalk, DelboaCommunity, DelboaGram, DelboaLive, DelboaGuild, DelboaSchedule, DelboaCalendar)
```text
[JSX COMPONENT: DelboaDevice]
trigger: Always            # i618 jsx_meta_index.json trigger_mode=null -> author default = included every turn
usage: (empty)             # i618 compiled carries no usage string; author left default
props:
  currentUser: string = ""
  date: string = ""
  time: string = ""
  mana: number = -1
  initialApp: string = "home"
  rooms: array = []
  contacts: array = []
  posts: array = []
  feed: array = []
  streams: array = []
  quests: array = []
  demo: boolean = false
example: <DelboaDevice currentUser="" date="" time="" mana={-1} initialApp="home" rooms={[]} />
```

## Work `2948d7b7-9c71-4121-968c-a37c0c8b9e20` (4 components, display_order 0..3)

### `EdnStart`  (compiled 18609 chars; imports: react, lucide-react)
```text
[JSX COMPONENT: EdnStart]
trigger: Always            # i618 jsx_meta_index.json trigger_mode=null -> author default = included every turn
usage: (empty)             # i618 compiled carries no usage string; author left default
props:
  mode: string = '…'
  date: string = '…'
  time: string = '…'
  place: string = '…'
  note: string = '…'
  cast: array = []
example: <EdnStart mode="…" date="…" time="…" place="…" note="…" cast={[]} />
```

### `EdnStatus`  (compiled 91520 chars; imports: react, lucide-react)
```text
[JSX COMPONENT: EdnStatus]
trigger: Always            # i618 jsx_meta_index.json trigger_mode=null -> author default = included every turn
usage: (empty)             # i618 compiled carries no usage string; author left default
props:
  mode: string = '…'
  date: string = '…'
  event: string = ''
  time: string = '…'
  place: string = '…'
  cast: array = []
  bond: string = ''
  me: array = []
  name: string = ''
example: <EdnStatus mode="…" date="…" event="" time="…" place="…" cast={[]} />
```

### `EdnFeed`  (compiled 23646 chars; imports: react, lucide-react)
```text
[JSX COMPONENT: EdnFeed]
trigger: Always            # i618 jsx_meta_index.json trigger_mode=null -> author default = included every turn
usage: (empty)             # i618 compiled carries no usage string; author left default
props:
  kind: string = '…'
  time: string = '…'
  posts: array = []
example: <EdnFeed kind="…" time="…" posts={[]} />
```

### `EdnTalk`  (compiled 19461 chars; imports: react, lucide-react)
```text
[JSX COMPONENT: EdnTalk]
trigger: Always            # i618 jsx_meta_index.json trigger_mode=null -> author default = included every turn
usage: (empty)             # i618 compiled carries no usage string; author left default
props:
  time: string = '…'
  name: string = ''
  rooms: array = []
example: <EdnTalk time="…" name="" rooms={[]} />
```

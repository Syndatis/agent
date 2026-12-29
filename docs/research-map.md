# Research map

The map shows the major areas of what you work on, drawn from the knowledge
base's topics and from top-level sessions. Open **Research map** in the desktop
sidebar (`?view=map`), or on the phone the map button on the Projects tab (also
under Settings > Manage).

- **Size and order.** An area's score is its share of the largest area's
  sessions plus its share of the largest one's topics. Bigger circles score
  higher, and the list beside the map is in the same order.
- **Lines** join areas that relate. Hover or open an area to see how; a line
  without words means the two only share projects.
- **Zooming in** on an area shows its [subgroups](#subgroups) as circles inside
  it. Clicking an area or a subgroup opens its note, relations, sessions, topics
  and folders.
- **The checkbox** on a circle, or beside a name in the list, selects it for a
  [chat](#a-chat-about-a-selection).

## Areas

The default native connection's model groups the topics and tasks into areas and
says how they relate. The first opening asks it once; **Regroup** asks again and
keeps the names that still hold. Until then, and when no model answers, each
project is an area. The request runs under the connection's own output limit, and
a reasoning model can need 40,000 tokens or more for it; the map says so when the
limit cut the answer off.

The counts are always current: a topic or session filed after the grouping is
placed by its project and its words.

## Subgroups

The first time you zoom in on an area or open it, the default native connection's
model divides it into 2 to 10 subgroups, the separate lines of work inside it.
This takes a request of its own per area, and two areas are divided at a time. An
area with fewer than six topics and sessions is not divided, and neither is a
subgroup. **Divide it again**, in the opened area, asks for new subgroups and
keeps the names that still hold.

The model is given the area's topics and its 200 newest sessions. Older sessions,
and whatever is filed later, go to the subgroup whose words they share. What fits
none stays in the area alone, and the opened area says how much that is.

Regrouping the map keeps the subgroups and notes of each area that is still on it.

## Notes

Opening an area or subgroup that has no note has the same model write one, from up to 40
knowledge-base entries and 40 sessions of the area, their activity log and the
neighbouring areas. The note is kept, and marked when five or more entries or
sessions came after it; **Write it again** replaces it. Grouping and notes send
session titles, summaries and knowledge-base entries to that connection's
provider.

## A chat about a selection

Tick any mix of areas and subgroups, up to 100. Ticking an area takes all of it;
unticking one of its subgroups then leaves the others selected. The bar below the
map lists what is selected. Pick a connection there and choose **Open chat about
selection**. **Default** is the starred connection; the map remembers the last
one you picked.

The chat is given the note, topics, relations and latest sessions of each
selected area and subgroup, shortened when there are many, and two tools to read
further: `area_read` (an area's topics, sessions and entries) and `area_search`.
It is filed under the areas' project when they share one, otherwise under General.

- **On a text connection** it has the tools of a
  [project's main chat](workspace-coordination.md#main-chats), and may work in the
  folders of everything selected (at most 12), moving between them with `fs_cwd`
  without being asked.
- **On a coding agent** (Claude Code, Codex, Antigravity, Mistral Agents) it runs
  that agent with its own tools and starts in the most used folder. Claude Code
  and Codex may also write in the other folders. For Codex, this replaces a
  `sandbox_workspace_write.writable_roots` of your own in that chat.

## Storage and API

Areas, subgroups and notes are kept in `~/.synagent/research-map.json`
(`SYNDATIS_RESEARCH_MAP_FILE`).

All routes require authentication: `GET /api/research-map`,
`POST /api/research-map/regroup`, `GET /api/research-map/areas/:id`,
`POST /api/research-map/areas/:id/note`,
`POST /api/research-map/areas/:id/subgroups`, and
`POST /api/research-map/chat {areas, connectionId?}`. A subgroup's id is
`<area>.<subgroup>`; the detail, note and chat routes take it like an area's.

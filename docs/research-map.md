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
- **Zooming in** shows an area's topics. Selecting an area opens its note, its
  relations, sessions, topics and folders.

## Areas

The default native connection's model groups the topics and tasks into areas and
says how they relate. The first opening asks it once; **Regroup** asks again and
keeps the names that still hold. Until then, and when no model answers, each
project is an area. The request runs under the connection's own output limit, and
a reasoning model can need 40,000 tokens or more for it; the map says so when the
limit cut the answer off.

The counts are always current: a topic or session filed after the grouping is
placed by its project and its words.

## Notes

Opening an area that has no note has the same model write one, from up to 40
knowledge-base entries and 40 sessions of the area, their activity log and the
neighbouring areas. The note is kept, and marked when five or more entries or
sessions came after it; **Write it again** replaces it. Grouping and notes send
session titles, summaries and knowledge-base entries to that connection's
provider.

## A chat on several areas

Tick up to 12 areas and choose **Start a chat**. The chat is given each area's
note, topics and relations, and two tools to read further: `area_read` (an
area's topics, sessions and entries) and `area_search`. It has the tools of a
[project's main chat](workspace-coordination.md#main-chats), and may work in the
folders of all the chosen areas (at most 12), moving between them with `fs_cwd`
without being asked. It is filed under the areas' project when they share one,
otherwise under General.

## Storage and API

Areas and notes are kept in `~/.synagent/research-map.json`
(`SYNDATIS_RESEARCH_MAP_FILE`).

All routes require authentication: `GET /api/research-map`,
`POST /api/research-map/regroup`, `GET /api/research-map/areas/:id`,
`POST /api/research-map/areas/:id/note`, and
`POST /api/research-map/chat {areas, connectionId?}`.

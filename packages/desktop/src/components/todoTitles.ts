import React from 'react';

/**
 * A TODO element's title by its id, from the lists the session view holds.
 * Tool-call labels read it so a `todo_update` that names an element by id
 * still reads as its title. `list` is the list the call named; without one
 * the session's own list is meant. An id is looked up in that list alone,
 * and a list that is not loaded answers nothing.
 */
export const TodoTitlesContext = React.createContext<(id: string, list?: string) => string | undefined>(() => undefined);

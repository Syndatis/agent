import React, { useState, useCallback } from 'react';

import styles from '../StateEditor.module.css';

/**
 * Common ability patterns organized by category.
 */
const ABILITY_CATEGORIES = [
  {
    name: 'File System',
    abilities: [
      { pattern: 'file:read', description: 'Read files' },
      { pattern: 'file:write', description: 'Write/create files' },
      { pattern: 'file:delete', description: 'Delete files' },
      { pattern: 'file:search', description: 'Search files and directories' },
      { pattern: 'file:*', description: 'All file operations' },
    ],
  },
  {
    name: 'Shell',
    abilities: [
      { pattern: 'shell:exec', description: 'Execute shell commands' },
      { pattern: 'shell:script', description: 'Run scripts' },
      { pattern: 'shell:*', description: 'All shell operations' },
    ],
  },
  {
    name: 'Network',
    abilities: [
      { pattern: 'network:http', description: 'Make HTTP requests' },
      { pattern: 'network:fetch', description: 'Fetch web content' },
      { pattern: 'network:*', description: 'All network operations' },
    ],
  },
  {
    name: 'Internet',
    abilities: [
      { pattern: 'internet:search', description: 'Search the web' },
      { pattern: 'internet:browse', description: 'Browse websites' },
      { pattern: 'internet:*', description: 'All internet operations' },
    ],
  },
  {
    name: 'Database',
    abilities: [
      { pattern: 'database:read', description: 'Query database' },
      { pattern: 'database:write', description: 'Insert/update data' },
      { pattern: 'database:*', description: 'All database operations' },
    ],
  },
  {
    name: 'Code',
    abilities: [
      { pattern: 'code:analyze', description: 'Analyze code' },
      { pattern: 'code:generate', description: 'Generate code' },
      { pattern: 'code:test', description: 'Run tests' },
      { pattern: 'code:*', description: 'All code operations' },
    ],
  },
  {
    name: 'AI/LLM',
    abilities: [
      { pattern: 'ai:generate', description: 'Generate AI content' },
      { pattern: 'ai:analyze', description: 'AI analysis' },
      { pattern: 'ai:*', description: 'All AI operations' },
    ],
  },
];

interface AbilitySelectorProps {
  selectedAbilities: string[];
  onChange: (abilities: string[]) => void;
  label?: string;
  disabled?: boolean;
}

export const AbilitySelector: React.FC<AbilitySelectorProps> = ({
  selectedAbilities,
  onChange,
  label = 'Abilities',
  disabled = false,
}) => {
  const [customAbility, setCustomAbility] = useState('');
  const [expandedCategories, setExpandedCategories] = useState<Set<string>>(
    new Set(['File System', 'Shell'])
  );

  const toggleCategory = useCallback((categoryName: string) => {
    setExpandedCategories((prev) => {
      const next = new Set(prev);
      if (next.has(categoryName)) {
        next.delete(categoryName);
      } else {
        next.add(categoryName);
      }
      return next;
    });
  }, []);

  const toggleAbility = useCallback(
    (ability: string) => {
      if (disabled) return;

      const isSelected = selectedAbilities.includes(ability);
      if (isSelected) {
        onChange(selectedAbilities.filter((a) => a !== ability));
      } else {
        onChange([...selectedAbilities, ability]);
      }
    },
    [selectedAbilities, onChange, disabled]
  );

  const addCustomAbility = useCallback(() => {
    if (!customAbility.trim() || disabled) return;

    const pattern = customAbility.trim().toLowerCase();
    if (!selectedAbilities.includes(pattern)) {
      onChange([...selectedAbilities, pattern]);
    }
    setCustomAbility('');
  }, [customAbility, selectedAbilities, onChange, disabled]);

  const removeAbility = useCallback(
    (ability: string) => {
      if (disabled) return;
      onChange(selectedAbilities.filter((a) => a !== ability));
    },
    [selectedAbilities, onChange, disabled]
  );

  const handleKeyPress = useCallback(
    (e: React.KeyboardEvent) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        addCustomAbility();
      }
    },
    [addCustomAbility]
  );

  return (
    <div className={styles.abilitySelector}>
      <label className={styles.abilitySelectorLabel}>{label}</label>

      {/* Selected abilities */}
      <div className={styles.selectedAbilities}>
        {selectedAbilities.length === 0 ? (
          <span className={styles.noAbilities}>No abilities selected (no tools available)</span>
        ) : (
          selectedAbilities.map((ability) => (
            <span key={ability} className={styles.abilityTag}>
              {ability}
              {!disabled && (
                <button
                  type="button"
                  className={styles.removeAbility}
                  onClick={() => removeAbility(ability)}
                  title="Remove"
                >
                  &times;
                </button>
              )}
            </span>
          ))
        )}
      </div>

      {/* Custom ability input */}
      <div className={styles.customAbilityInput}>
        <input
          type="text"
          value={customAbility}
          onChange={(e) => setCustomAbility(e.target.value)}
          onKeyPress={handleKeyPress}
          placeholder="Custom pattern (e.g., git:commit)"
          disabled={disabled}
        />
        <button
          type="button"
          onClick={addCustomAbility}
          disabled={disabled || !customAbility.trim()}
        >
          Add
        </button>
      </div>

      {/* Ability categories */}
      <div className={styles.abilityCategories}>
        {ABILITY_CATEGORIES.map((category) => (
          <div key={category.name} className={styles.abilityCategory}>
            <button
              type="button"
              className={styles.categoryHeader}
              onClick={() => toggleCategory(category.name)}
            >
              <span className={styles.categoryToggle}>
                {expandedCategories.has(category.name) ? '▼' : '▶'}
              </span>
              <span className={styles.categoryName}>{category.name}</span>
            </button>

            {expandedCategories.has(category.name) && (
              <div className={styles.categoryAbilities}>
                {category.abilities.map((ability) => {
                  const isSelected = selectedAbilities.includes(ability.pattern);
                  return (
                    <label
                      key={ability.pattern}
                      className={`${styles.abilityOption} ${isSelected ? styles.selected : ''}`}
                    >
                      <input
                        type="checkbox"
                        checked={isSelected}
                        onChange={() => toggleAbility(ability.pattern)}
                        disabled={disabled}
                      />
                      <span className={styles.abilityPattern}>{ability.pattern}</span>
                      <span className={styles.abilityDescription}>{ability.description}</span>
                    </label>
                  );
                })}
              </div>
            )}
          </div>
        ))}
      </div>
    </div>
  );
};

export default AbilitySelector;

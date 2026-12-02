import { createContext, useContext, useState, useEffect, useCallback } from 'react';

const FilterContext = createContext(null);

const sanitizeString = (val, maxLen = 255) => {
  if (typeof val !== 'string') return '';
  return val.trim().slice(0, maxLen);
};

const sanitizeRange = (val, allowCustom = false) => {
  if (val === 'today') return 'today';
  if (allowCustom && val === 'custom') return 'custom';
  const num = Number(val);
  if (Number.isFinite(num) && num > 0 && num <= 87600) return num;
  return 168;
};

export function FilterProvider({ children }) {
  const [range, setRangeState] = useState(() => {
    const saved = localStorage.getItem('iochunt_filter_range');
    return sanitizeRange(saved, false);
  });
  
  const [machine, setMachineState] = useState(() => {
    return sanitizeString(localStorage.getItem('iochunt_filter_machine') || '');
  });

  const [aggregator, setAggregatorState] = useState(() => {
    return sanitizeString(localStorage.getItem('iochunt_filter_aggregator') || '');
  });

  const [globalVersion, setGlobalVersion] = useState(() => {
    const saved = Number(localStorage.getItem('iochunt_filter_version'));
    return Number.isFinite(saved) && saved >= 0 ? saved : 1;
  });

  const bumpVersion = useCallback(() => {
    setGlobalVersion(prev => {
      const next = prev + 1;
      localStorage.setItem('iochunt_filter_version', String(next));
      return next;
    });
  }, []);

  const setRange = useCallback((nextVal) => {
    const clean = sanitizeRange(nextVal, false);
    setRangeState(prev => {
      if (prev !== clean) bumpVersion();
      return clean;
    });
  }, [bumpVersion]);

  const setMachine = useCallback((nextVal) => {
    const clean = sanitizeString(nextVal);
    setMachineState(prev => {
      if (prev !== clean) bumpVersion();
      return clean;
    });
  }, [bumpVersion]);

  const setAggregator = useCallback((nextVal) => {
    const clean = sanitizeString(nextVal);
    setAggregatorState(prev => {
      if (prev !== clean) bumpVersion();
      return clean;
    });
  }, [bumpVersion]);

  // Persist to localStorage on change
  useEffect(() => {
    localStorage.setItem('iochunt_filter_range', String(range));
  }, [range]);

  useEffect(() => {
    localStorage.setItem('iochunt_filter_machine', machine);
  }, [machine]);

  useEffect(() => {
    localStorage.setItem('iochunt_filter_aggregator', aggregator);
  }, [aggregator]);

  return (
    <FilterContext.Provider value={{
      range, setRange,
      machine, setMachine,
      aggregator, setAggregator,
      globalVersion
    }}>
      {children}
    </FilterContext.Provider>
  );
}

export function useFilter() {
  const context = useContext(FilterContext);
  if (!context) {
    throw new Error('useFilter must be used within a FilterProvider');
  }
  return context;
}

/**
 * One-way Global Scope + Local Page Override hook.
 * - Changing the Global Navbar bumps `globalVersion` and resets all page overrides.
 * - Changing an inside-page filter only saves a local override for `pageKey`
 *   without mutating the Global Navbar or other pages.
 */
export function usePageFilters(pageKey) {
  const {
    range: globalRange,
    machine: globalMachine,
    aggregator: globalAggregator,
    globalVersion
  } = useFilter();

  const storageKey = `iochunt_page_override_${sanitizeString(pageKey, 64)}`;

  const readValidOverride = useCallback(() => {
    try {
      const raw = localStorage.getItem(storageKey);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || parsed.version !== globalVersion) {
        localStorage.removeItem(storageKey);
        return null;
      }
      const clean = { version: globalVersion };
      if ('aggregator' in parsed) clean.aggregator = sanitizeString(parsed.aggregator);
      if ('machine' in parsed) clean.machine = sanitizeString(parsed.machine);
      if ('range' in parsed) clean.range = sanitizeRange(parsed.range, true);
      return clean;
    } catch {
      localStorage.removeItem(storageKey);
      return null;
    }
  }, [storageKey, globalVersion]);

  const [override, setOverride] = useState(readValidOverride);

  // When globalVersion changes (user changed the top navbar), clear local override
  useEffect(() => {
    setOverride(readValidOverride());
  }, [readValidOverride]);

  const updateOverride = useCallback((patch) => {
    setOverride(prev => {
      const base = (prev && prev.version === globalVersion) ? { ...prev } : { version: globalVersion };
      const next = { ...base, ...patch, version: globalVersion };
      try {
        localStorage.setItem(storageKey, JSON.stringify(next));
      } catch {
        // Ignore storage quota errors
      }
      return next;
    });
  }, [globalVersion, storageKey]);

  const resetToGlobal = useCallback(() => {
    localStorage.removeItem(storageKey);
    setOverride(null);
  }, [storageKey]);

  const aggregator = (override && 'aggregator' in override) ? override.aggregator : globalAggregator;
  const machine = (override && 'machine' in override) ? override.machine : globalMachine;
  const rawRange = (override && 'range' in override) ? override.range : globalRange;
  const range = String(rawRange);

  const setAggregator = useCallback((val) => {
    updateOverride({ aggregator: sanitizeString(val) });
  }, [updateOverride]);

  const setMachine = useCallback((val) => {
    updateOverride({ machine: sanitizeString(val) });
  }, [updateOverride]);

  const setRange = useCallback((val) => {
    updateOverride({ range: sanitizeRange(val, true) });
  }, [updateOverride]);

  const isOverridden = Boolean(
    override && (
      ('aggregator' in override && override.aggregator !== globalAggregator) ||
      ('machine' in override && override.machine !== globalMachine) ||
      ('range' in override && String(override.range) !== String(globalRange))
    )
  );

  return {
    aggregator,
    setAggregator,
    machine,
    setMachine,
    range,
    setRange,
    isOverridden,
    resetToGlobal,
    globalAggregator,
    globalMachine,
    globalRange
  };
}

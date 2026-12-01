import { readStorage, writeStorage } from '../storage';
import { diameterLabel, ghostCompletion, searchFeatures, shortType, type LunarFeature } from '../search/features';
import { goToFeature } from './navigation';
import type { Session } from './session';
import { invalidate } from './session';

export function installUi(session: Session): { refresh(): void } {
  const { dom } = session;
  let suggestions: LunarFeature[] = [];
  let selected = 0;

  const searchOpen = (): boolean => !dom.search.hidden;

  const paint = (): void => {
    dom.suggestions.replaceChildren();
    suggestions.forEach((feature, index) => {
      const item = document.createElement('li');
      item.id = `s${index}`;
      item.setAttribute('role', 'option');
      item.setAttribute('aria-selected', String(index === selected));
      item.dataset.i = String(index);
      const name = document.createElement('span');
      name.className = 'nm';
      name.textContent = feature.name;
      const meta = document.createElement('span');
      meta.className = 'mt';
      meta.textContent = `${shortType(session.featureTypes, feature.type)} · ${diameterLabel(feature.d)} km`;
      item.append(name, meta);
      dom.suggestions.append(item);
    });
    updateGhost();
  };

  const updateGhost = (): void => {
    dom.ghost.textContent = ghostCompletion(dom.query.value, suggestions[selected]?.name);
    [...dom.suggestions.children].forEach((item, index) => {
      item.setAttribute('aria-selected', String(index === selected));
    });
    dom.query.setAttribute('aria-activedescendant', suggestions.length ? `s${selected}` : '');
  };

  const renderSuggestions = (): void => {
    suggestions = searchFeatures(session.features, dom.query.value);
    selected = 0;
    paint();
  };

  const closeSearch = (): void => {
    dom.search.hidden = true;
    dom.searchBtn.setAttribute('aria-expanded', 'false');
    dom.query.blur();
  };

  const openSearch = (): void => {
    if (session.paused) return;
    dom.search.hidden = false;
    dom.searchBtn.setAttribute('aria-expanded', 'true');
    dom.query.focus();
    dom.query.select();
    renderSuggestions();
  };

  const togglePause = (force?: boolean): void => {
    session.paused = force !== undefined ? force : !session.paused;
    dom.pause.hidden = !session.paused;
    dom.pauseBtn.setAttribute('aria-expanded', String(session.paused));
    session.keys.clear();
    session.joy = [0, 0];
    dom.knob.style.transform = '';
    if (session.paused) {
      closeSearch();
      dom.resume.focus({ preventScroll: true });
    } else session.canvas.focus();
  };

  session.ui = { togglePause, closeSearch, openSearch, searchOpen };

  const labelToggle = document.querySelector<HTMLInputElement>('#labToggle');
  const invert = document.querySelector<HTMLInputElement>('#invY');
  if (!labelToggle || !invert) throw new Error('viewer controls are missing');
  labelToggle.addEventListener('change', () => {
    session.showLabels = labelToggle.checked;
    invalidate(session);
  });
  session.invertY = readStorage('moon.invertY') === '1';
  invert.checked = session.invertY;
  invert.addEventListener('change', () => {
    session.invertY = invert.checked;
    writeStorage('moon.invertY', session.invertY ? '1' : null);
  });

  dom.pauseBtn.addEventListener('click', () => togglePause());
  dom.resume.addEventListener('click', () => togglePause(false));
  dom.pause.addEventListener('click', (event) => {
    if (event.target instanceof HTMLElement && event.target.id === 'pause') togglePause(false);
  });
  dom.searchBtn.addEventListener('click', () => (searchOpen() ? closeSearch() : openSearch()));
  dom.query.addEventListener('input', renderSuggestions);
  dom.query.addEventListener('keydown', (event) => {
    if (event.key === 'ArrowDown') {
      selected = Math.min(suggestions.length - 1, selected + 1);
      updateGhost();
      event.preventDefault();
    } else if (event.key === 'ArrowUp') {
      selected = Math.max(0, selected - 1);
      updateGhost();
      event.preventDefault();
    } else if ((event.key === 'Tab' || event.key === 'ArrowRight') && dom.ghost.textContent && dom.query.selectionStart === dom.query.value.length) {
      const pick = suggestions[selected];
      if (pick) {
        dom.query.value = pick.name;
        renderSuggestions();
      }
      event.preventDefault();
    } else if (event.key === 'Enter') {
      const pick = suggestions[selected];
      if (pick) goToFeature(session, pick);
      event.preventDefault();
    }
  });
  dom.suggestions.addEventListener('pointerdown', (event) => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    const item = target.closest('li');
    if (!(item instanceof HTMLElement)) return;
    const index = Number(item.dataset.i);
    const pick = suggestions[index];
    if (!pick) return;
    event.preventDefault();
    goToFeature(session, pick);
  });

  return { refresh: renderSuggestions };
}

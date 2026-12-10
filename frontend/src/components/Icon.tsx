export type IconName = 'home' | 'round' | 'globe' | 'models' | 'history' | 'fees' | 'settings' | 'plus' | 'menu' | 'chevron' | 'moon' | 'sun' | 'terminal' | 'chat' | 'arrow' | 'columns' | 'list';

const paths: Record<IconName, string> = {
  home: 'M3 10 12 3l9 7v10h-6v-6H9v6H3z',
  round: 'M12 2.8 20 7.4v9.2l-8 4.6-8-4.6V7.4z M12 8v8 M8.5 10l7 4 M15.5 10l-7 4',
  globe: 'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0 M2 12h20 M12 2c5 5 5 15 0 20-5-5-5-15 0-20z',
  models: 'M4 4h7v7H4z M14 4h6v7h-6z M4 14h7v6H4z M14 14h6v6h-6z',
  history: 'M3 5v5h5 M3 10a9 9 0 1 1 0 5 M12 7v5l3 2',
  fees: 'M4 20h16 M6 16v-5 M12 16V5 M18 16V8',
  settings: 'M4 6h16 M4 12h16 M4 18h16 M8 3v6 M16 9v6 M10 15v6',
  plus: 'M12 5v14 M5 12h14',
  menu: 'M4 6h16 M4 12h16 M4 18h16',
  chevron: 'm9 5 7 7-7 7',
  moon: 'M20 15A9 9 0 0 1 9 4 9 9 0 1 0 20 15z',
  sun: 'M16 12a4 4 0 1 1-8 0 4 4 0 1 1 8 0 M12 2v2 M12 20v2 M2 12h2 M20 12h2 M5 5l1.4 1.4 M17.6 17.6 19 19 M19 5l-1.4 1.4 M6.4 17.6 5 19',
  terminal: 'm5 7 5 5-5 5 M13 17h6',
  chat: 'M4 5h16v11H9l-5 4z M8 9h8 M8 12h6',
  arrow: 'M4 12h15m-6-6 6 6-6 6',
  columns: 'M3 5h18v14H3z M12 5v14',
  list: 'M8 6h13 M8 12h13 M8 18h13 M3 6h1 M3 12h1 M3 18h1',
};

export function Icon({ name }: { name: IconName }) {
  return <svg className="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={paths[name]} /></svg>;
}

import { createRoot } from 'react-dom/client';
import '@vscode/codicons/dist/codicon.css';
import App from './App';
import { acquireHost } from './host';
import { watchHighlightTheme } from './lib/highlight';
import './styles.css';
import './markdown.css';
import './tool.css';

const host = acquireHost();
watchHighlightTheme();

createRoot(document.getElementById('root')!).render(<App host={host} />);

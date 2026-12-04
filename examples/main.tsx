import { createRoot } from 'react-dom/client';
import { RuntimeEntry } from './RuntimeEntry';
import { adoptBrowserPersonLink } from './browserPerson';
import './site.css';

adoptBrowserPersonLink();
createRoot(document.getElementById('root')!).render(<RuntimeEntry />);

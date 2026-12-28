import { createRoot } from 'react-dom/client';
import { WorkItemViewerPage } from './WorkItemViewerPage';
import { adoptBrowserPersonLink } from './browserPerson';
import './site.css';

adoptBrowserPersonLink();
createRoot(document.getElementById('root')!).render(<WorkItemViewerPage />);

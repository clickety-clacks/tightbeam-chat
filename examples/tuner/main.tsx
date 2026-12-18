import { createRoot } from 'react-dom/client';
import { TunerApp } from './TunerApp';
import '../site.css';
import './tuner.css';

createRoot(document.getElementById('root')!).render(<TunerApp />);

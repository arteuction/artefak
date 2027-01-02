import '@testing-library/jest-dom/vitest';

import { configure } from '@testing-library/react';

// A page that is loaded on demand can take more than the usual second on a busy machine.
configure({ asyncUtilTimeout: 4000 });

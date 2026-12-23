import { createMocks } from './mocks.ts';
import { effect, observe } from './witness.ts';

createMocks({ effect, observe }).listen(8090, () => console.log('mock APIs ready'));
process.on('SIGTERM', () => process.exit(0));

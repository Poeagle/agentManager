import { createLimitedRead } from './limited-read';

export const readTablePermission = createLimitedRead(10);

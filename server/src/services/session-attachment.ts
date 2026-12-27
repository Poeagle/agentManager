import {getSession,isSessionActive,recoverSessionOnAttach} from './session-manager.js';

/** Only reconnect an existing managed session. */
export async function attachExistingSession(id:string):Promise<boolean> {
  const session=getSession(id);
  if(!session || !['running','detached'].includes(session.status))return false;
  if(isSessionActive(id))return true;
  return recoverSessionOnAttach(id);
}

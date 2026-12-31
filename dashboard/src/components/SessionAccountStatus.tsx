import {skipToken,useQuery} from '@tanstack/react-query';
import {sessionAgent} from '../lib/agents';
import type {AuthStatus,Session} from '../lib/api';
import {accountView} from './account-views';

export function ActiveSessionAccountStatus({session,phone}: {session:Session;phone?:boolean}) {
  const auth=useQuery<AuthStatus>({queryKey:['auth-status'],queryFn:skipToken});
  const View=accountView(sessionAgent(session));
  return <View session={session} phone={phone} user={auth.data?.user??null}/>;
}

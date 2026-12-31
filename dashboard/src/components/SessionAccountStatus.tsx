import {skipToken,useQuery} from '@tanstack/react-query';
import type {AuthStatus,Session} from '../lib/api';
import {AccountView} from './account-views';

export function ActiveSessionAccountStatus({session,phone}: {session:Session;phone?:boolean}) {
  const auth=useQuery<AuthStatus>({queryKey:['auth-status'],queryFn:skipToken});
  return <AccountView session={session} phone={phone} user={auth.data?.user??null}/>;
}

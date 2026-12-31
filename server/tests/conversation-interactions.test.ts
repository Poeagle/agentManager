import {describe,expect,it} from 'vitest';
import {nativeInteraction,nativeInteractionAnswer,conversationAsyncQuestions,conversationQuestionReply} from '../src/services/agents/codex/interactions.js';
import {conversationQuestionReply as platformReply} from '../src/services/conversation-question-reply.js';
import {nativeConversationInput} from '../src/services/conversation-attachments.js';
const request=(method:string,params:any)=>({id:'request',method,params:{threadId:'thread',turnId:'turn',...params}});
describe('structured human requests',()=>{
  it('keeps attachment-bearing async replies recognizable in native echoes and durable history',()=>{
    const envelope='<send_user_message_question_reply>\n'+JSON.stringify([{questionItemId:'q',question:'截图？',answer:'请看附件'}])+'\n</send_user_message_question_reply>';
    const input=nativeConversationInput(envelope,[{kind:'image',name:'shot.png',path:'/project/.agentmanager/pastes/shot.png'},{kind:'file',name:'report.txt',path:'/project/.agentmanager/pastes/report.txt'}]);
    expect(conversationQuestionReply(input[0].text)?.answers).toEqual([{question_id:'q',question:'截图？',answer:'请看附件'}]);
    expect(conversationQuestionReply(envelope+'\n[Image #1]\n任意额外正文')).toBeUndefined();
  });
  it('maps question attachments to references for a text-only native question protocol',()=>{
    const params={questions:[{id:'q',question:'证据',isOther:true,options:null}]},card=nativeInteraction(request('item/tool/requestUserInput',params),'thread')!;
    const attached={q:[{kind:'image',name:'截图.png',path:'/project/.agentmanager/pastes/image.png'}]};
    expect(nativeInteractionAnswer(card,params,{answers:{q:{answers:['请看附件']}},attachments:attached})).toEqual({answers:{q:{answers:['请看附件\n\n附件：\n- 截图.png: /project/.agentmanager/pastes/image.png']}}});
    expect(()=>nativeInteractionAnswer(card,params,{answers:{q:{answers:['请看附件']}},attachments:{other:attached.q}})).toThrow('不属于');
  });
  it('exports native IDs and decodes only complete question reply envelopes',()=>{
    const q=conversationAsyncQuestions({id:'call-test',delivery:'async',questions:[{title:'去哪？',options:['A','B']}]})!;
    expect(q[0].id).toBe(JSON.stringify(['request_user_input_async','call-test',0]));
    const body={questionItemId:q[0].id,question:'去哪？',answer:'测试'};
    const envelope='<send_user_message_question_reply>'+JSON.stringify([body])+'</send_user_message_question_reply>';
    expect(conversationQuestionReply(envelope)).toEqual({text:'回复你的提问：\n1. 去哪？\n我的回答：测试',answers:[{question_id:q[0].id,question:'去哪？',answer:'测试'}]});
    const ide='# Context from my IDE setup:\nfile\n## My request for Codex:\n'+envelope;
    expect(platformReply(ide)).toBeUndefined();
    expect(conversationQuestionReply(ide)).toEqual(platformReply(envelope));
    expect(conversationQuestionReply('quoted '+envelope)).toBeUndefined();expect(conversationQuestionReply(envelope+' trailing')).toBeUndefined();
  });
  it('recognizes actual nonblocking AgentMessage metadata without inferring questions from text',()=>{
    const questions=[{title:'想去哪里？',options:['太空','深海','森林']}];
    expect(conversationAsyncQuestions({delivery:'async',questions})).toEqual(questions);
    for(const item of [{questions},{delivery:'async',questions:[]},{delivery:'async',questions:[{title:'x',options:[42]}]},{delivery:'async',questions:[{title:'',options:null}]}])expect(conversationAsyncQuestions(item)).toBeUndefined();
  });
  it('ignores unknown tools, non-requests, other threads and malformed question sets',()=>{
    for(const frame of [request('item/tool/call',{}),{method:'item/tool/requestUserInput',params:{}},request('item/tool/requestUserInput',{questions:[]}),request('item/tool/requestUserInput',{questions:[{id:'q',question:'a'},{id:'q',question:'b'}]})])expect(nativeInteraction(frame,'thread')).toBeNull();
    expect(nativeInteraction(request('item/fileChange/requestApproval',{}),'other')).toBeNull();
  });
  it('validates all questions, custom input and secret answers without reflecting them into cards',()=>{
    const params={questions:[{id:'q',question:'范围',isOther:true,options:[{label:'试用',description:'隔离'}]},{id:'secret',question:'口令',isSecret:true,options:null}],isBlocking:false};
    const card=nativeInteraction(request('item/tool/requestUserInput',params),'thread')!;
    expect(card.blocking).toBe(false);
    const answer={answers:{q:{answers:['自定义范围']},secret:{answers:['private-value']}}};
    expect(nativeInteractionAnswer(card,params,answer)).toEqual(answer);
    expect(JSON.stringify(card)).not.toContain('private-value');
    expect(()=>nativeInteractionAnswer(card,params,{answers:{q:{answers:['试用']}}})).toThrow('全部问题');
    expect(()=>nativeInteractionAnswer(card,params,{answers:{q:{answers:['试用','正式']},secret:{answers:['abc']}}})).toThrow();
  });
  it('permits only one-shot decisions and builds grants from the native request',()=>{
    for(const method of ['item/commandExecution/requestApproval','item/fileChange/requestApproval','item/permissions/requestApproval']) {
      const params={permissions:{network:{enabled:true},fileSystem:null}},card=nativeInteraction(request(method,params),'thread')!;
      expect(()=>nativeInteractionAnswer(card,params,{decision:'acceptForSession'})).toThrow();
      expect(nativeInteractionAnswer(card,params,{decision:'accept',permissions:{fileSystem:{write:['/']}}})).toEqual(card.kind==='permissions'?{permissions:{network:{enabled:true}},scope:'turn'}:{decision:'accept'});
      expect(nativeInteractionAnswer(card,params,{decision:'decline'})).toEqual(card.kind==='permissions'?{permissions:{},scope:'turn'}:{decision:'decline'});
    }
  });
});

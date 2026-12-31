import { createHash } from 'node:crypto';

const object=(value:unknown):value is Record<string,any>=>!!value && typeof value==='object' && !Array.isArray(value);

export interface ConversationQuestionReply {question_id:string;question:string;answer:string}
const start='<send_user_message_question_reply>',end='</send_user_message_question_reply>';

export function encodeConversationQuestionReply(answers: ConversationQuestionReply[]): string {
  const items=answers.map(({question_id,question,answer})=>({questionItemId:question_id,question,answer}));
  return `${start}\n${JSON.stringify(items)}\n${end}`;
}

/** Correlate a structured answer with later native messages without changing its body. */
export function questionReplyReference(answers: ConversationQuestionReply[]): string {
  const key=JSON.stringify(answers.map(answer=>[answer.question_id,answer.answer]));
  return 'native:question-'+createHash('sha256').update(key).digest('hex').slice(0,40);
}
// Platform reply envelope emitted by web and channel clients, also present in archived transcripts.
export function conversationQuestionReply(text:string):{text:string;answers:ConversationQuestionReply[]}|undefined {
  let value=text.trim();
  if(!value.startsWith(start))return;
  const boundary=value.lastIndexOf(end);if(boundary<start.length)return;
  // Native image spans and file references are appended to the user input.
  // Keep resolving the original question, but reject arbitrary trailing text.
  const suffix=value.slice(boundary+end.length).trim();
  if(suffix&&!/^(?:\[Image #\d+\]\s*)*(?:附件：\n(?:- [^\r\n]+: \/[^\r\n]+(?:\n|$)){1,8})?$/.test(suffix))return;
  value=value.slice(0,boundary+end.length);
  try {
    const parsed=JSON.parse(value.slice(start.length,-end.length)),items=Array.isArray(parsed)?parsed:[parsed];
    if(!items.length||items.length>20)return;
    const answers:ConversationQuestionReply[]=[];
    for(const q of items) {
      if(!object(q)||typeof q.questionItemId!=='string'||!q.questionItemId||q.questionItemId.length>512||typeof q.question!=='string'||q.question.length>12000||typeof q.answer!=='string'||q.answer.length>128*1024)return;
      answers.push({question_id:q.questionItemId,question:q.question,answer:q.answer});
    }
    return {text:'回复你的提问：\n'+answers.map((q,index)=>`${index+1}. ${q.question}\n我的回答：${q.answer}`).join('\n\n'),answers};
  }catch{return;}
}

import {useEffect, useRef, useState, type RefObject} from 'react';
import './PhonePinyin.css';

type Dictionary = typeof import('pinyin-ime/dictionary/google_pinyin_dict')['dict'];
type Editor = HTMLTextAreaElement | HTMLDivElement;
type Choice = {word:string; rest:string};

function candidates(dict:Dictionary, raw:string):Choice[] {
  const syllables=raw.toLowerCase().trim().split(/[\s'’]+/);
  const result:Choice[]=[];
  function words(key:string, length:number) {
    if(!Object.hasOwn(dict,key))return [];
    return dict[key].filter(entry=>entry.w.length===length).sort((a,b)=>b.f-a.f).map(entry=>entry.w);
  }
  // Prefer whole phrases. Keep single characters available for names and
  // uncommon combinations, then offer the remaining syllables in place.
  if(syllables.length>1 && syllables.length<=8) {
    const common=syllables.map(key=>words(key,1)[0]);
    if(common.every(Boolean) && !words(syllables.join(''),syllables.length).length){
      result.push({word:common.join(''),rest:''});
    }
  }
  for(let n=Math.min(syllables.length,8);n>0;n--){
    const rest=syllables.slice(n).join(' ');
    for(const word of words(syllables.slice(0,n).join(''),n)){
      result.push({word,rest});
    }
  }
  if(syllables.length===1 && !result.length && Object.hasOwn(dict,syllables[0])){
    for(const {w} of [...dict[syllables[0]]].sort((a,b)=>b.f-a.f))result.push({word:w,rest:''});
  }
  const seen=new Set<string>();
  return result.filter(({word})=>{
    if(seen.has(word))return false;
    seen.add(word);
    return true;
  }).slice(0,80);
}

// Only replace the marked span at the current caret. Never flatten the chat
// editor, which may contain inline images, file chips and several text nodes.
function choose(editor:Editor,raw:string,{word,rest}:Choice) {
  const plain=editor instanceof HTMLTextAreaElement;
  const selection=window.getSelection();
  const range=selection?.rangeCount ? selection.getRangeAt(0) : null;
  const node=range?.endContainer;
  if(!plain && (!(node instanceof Text) || !editor.contains(node)))return false;
  const end=plain ? editor.selectionEnd : range!.endOffset;
  const text=plain ? editor.value : node!.textContent!;
  // The IME may separate syllables with spaces in the field but apostrophes
  // in composition events. Only accept the exact spelling next to the caret.
  const spelling=raw.replace(/[\s'’]/g,'').toLowerCase();
  let start=end;
  let found='';
  while(start>0 && found.length<spelling.length){
    const c=text[--start];
    if(!/[\s'’]/.test(c))found=c.toLowerCase()+found;
  }
  if(found!==spelling)return false;
  // Finish native composition only after an explicit choice. Otherwise the
  // next key can replace the inserted characters with the unfinished pinyin.
  editor.blur();
  editor.focus({preventScroll:true});
  const value=word+rest;
  if(plain){
    if(editor.value!==text)return false;
    editor.setRangeText(value,start,end,'end');
  }else{
    if(!(node instanceof Text) || !editor.contains(node) || node.data!==text)return false;
    node.replaceData(start,end-start,value);
    selection!.collapse(node,start+value.length);
  }
  editor.dispatchEvent(new Event('input',{bubbles:true}));
  return true;
}

export function PhonePinyin({field}:{field:RefObject<Editor|null>}) {
  const [raw,setRaw]=useState('');
  const [dict,setDict]=useState<Dictionary>();
  const strip=useRef<HTMLDivElement>(null);
  useEffect(()=>{
    const editor=field.current;
    // Keep native candidates alone outside iOS home-screen web apps.
    const iosHome=(navigator as Navigator & {standalone?:boolean}).standalone ||
      (/iPhone|iPad|iPod/.test(navigator.userAgent) && window.matchMedia?.('(display-mode: standalone)').matches);
    if(!editor || !iosHome)return;
    let composing=false;
    const reset=()=>{composing=false;setRaw('');};
    const update=(event:Event)=>{
      composing=event.type==='compositionupdate';
      const text=(event as CompositionEvent|InputEvent).data;
      setRaw(text && /^[a-zü][a-zü\s'’]{0,63}$/i.test(text) ? text : '');
    };
    const input=(event:Event)=>{
      if((event as InputEvent).isComposing && !composing)update(event);
      else if(!composing)setRaw('');
    };
    editor.addEventListener('compositionupdate',update);
    editor.addEventListener('compositionend',reset);
    editor.addEventListener('blur',reset);
    editor.addEventListener('input',input);
    return ()=>{
      editor.removeEventListener('compositionupdate',update);
      editor.removeEventListener('compositionend',reset);
      editor.removeEventListener('blur',reset);
      editor.removeEventListener('input',input);
    };
  },[field]);
  useEffect(()=>{
    if(!raw || dict)return;
    let cancelled=false;
    void import('pinyin-ime/dictionary/google_pinyin_dict').then(module=>{
      if(!cancelled)setDict(module.dict);
    }).catch(()=>{ /* The native keyboard can still commit normally. */ });
    return ()=>{cancelled=true;};
  },[raw,dict]);
  useEffect(()=>{if(strip.current)strip.current.scrollLeft=0;},[raw]);
  if(!raw || !dict)return null;
  const items=candidates(dict,raw);
  if(!items.length)return null;
  return <div className="phone-pinyin" role="group" aria-label="拼音候选" ref={strip}>
    {items.map(item=><button type="button" key={item.word}
      onPointerDown={event=>event.preventDefault()} onMouseDown={event=>event.preventDefault()}
      onClick={()=>{
        if(field.current && choose(field.current,raw,item))setRaw(item.rest);
      }}>{item.word}</button>)}
  </div>;
}

import {useRef} from 'react';
import {fireEvent,render,screen} from '@testing-library/react';
import {afterEach,expect,it,vi} from 'vitest';
import {PhonePinyin} from '../src/components/PhonePinyin';

function NameField(){
  const field=useRef<HTMLTextAreaElement>(null);
  return <><textarea ref={field}/><PhonePinyin field={field}/></>;
}
function setup(standalone=true){
  vi.stubGlobal('navigator',{standalone,userAgent:'iPhone'});
  render(<NameField/>);
  const field=screen.getByRole('textbox') as HTMLTextAreaElement;
  field.focus();
  return field;
}
afterEach(()=>vi.unstubAllGlobals());

it('replaces only the marked phrase, including between existing text',async()=>{
  const field=setup();
  field.value='旧xiao lian稿';
  field.setSelectionRange(10,10);
  fireEvent.compositionUpdate(field,{data:"xiao'lian"});
  fireEvent.click(await screen.findByRole('button',{name:'笑脸'}));
  expect(field.value).toBe('旧笑脸稿');
  expect(field.selectionEnd).toBe(3);
  expect(screen.queryByRole('group')).toBeNull();
});
it('leaves ordinary input and native Chinese commits alone',async()=>{
  const field=setup();
  fireEvent.input(field,{target:{value:'pinyin'}});
  expect(screen.queryByRole('group')).toBeNull();
  fireEvent.compositionUpdate(field,{data:'pin yin'});
  await screen.findByRole('button',{name:'拼音'});
  fireEvent.compositionEnd(field,{data:'拼音'});
  fireEvent.input(field,{target:{value:'拼音'}});
  expect(field).toHaveValue('拼音');
  expect(screen.queryByRole('group')).toBeNull();
});
it('never replaces unrelated text when the selection moved',async()=>{
  const field=setup();
  field.value='保留xiao lian';
  fireEvent.compositionUpdate(field,{data:'xiao lian'});
  const button=await screen.findByRole('button',{name:'笑脸'});
  field.setSelectionRange(2,2);
  fireEvent.click(button);
  expect(field.value).toBe('保留xiao lian');
  fireEvent.blur(field);
  expect(screen.queryByRole('group')).toBeNull();
});
it('leaves normal browser sessions to the system keyboard',()=>{
  const field=setup(false);
  fireEvent.compositionUpdate(field,{data:'xiao lian'});
  expect(screen.queryByRole('group')).toBeNull();
});

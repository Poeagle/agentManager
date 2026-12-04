import {defaultTreeAdapter as tree,html,parse,serialize,type DefaultTreeAdapterTypes} from 'parse5';
import {isolatedPreviewRestrictions} from './html-preview';

const inertElements=new Set(['script','base','link','iframe','frame','frameset','object','embed','portal','fencedframe','template','noscript','noembed','noframes']);
const removedAttributes=new Set(['srcset','srcdoc','ping','action','formaction','target','autofocus','autoplay','manifest','codebase']);
const resourceAttributes=new Set(['src','background','poster']);
const safeResource=/^data:(?:image|audio|video)\/[^\s;,]+[;,]/i;
const previewPolicy=`default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; media-src data:; ${isolatedPreviewRestrictions}`;
type Element=DefaultTreeAdapterTypes.Element;

function attribute(element:Element,name:string) {
  return element.attrs.find(attr=>attr.name===name)?.value;
}

function cleanDocument(root:Element):boolean {
  const pending=[{node:root,depth:0}];
  let visited=0;
  while(pending.length){
    const {node,depth}=pending.pop()!;
    if(depth>128||++visited>12000)return false;
    node.attrs=node.attrs.filter(attr=>{
      const {name,value,prefix}=attr;
      if(name.startsWith('on')||removedAttributes.has(name)||prefix==='xml'&&name==='base')return false;
      if(name==='href'){
        const fragment=value.trim();
        if(!fragment.startsWith('#'))return false;
        // srcdoc resolves relative navigation against its embedding page.
        if(node.tagName==='a'||node.tagName==='area')attr.value='about:srcdoc'+fragment;
        return true;
      }
      if(resourceAttributes.has(name))return safeResource.test(value.trim());
      return true;
    });
    node.childNodes=node.childNodes.filter(child=>{
      if(!tree.isElementNode(child))return true;
      if(inertElements.has(child.tagName)||child.tagName==='meta'&&attribute(child,'http-equiv')!==undefined)return false;
      // A declarative SVG animation must not restore an outbound link.
      const animatedAttribute=attribute(child,'attributeName')?.trim().split(':').at(-1)?.toLowerCase();
      if(animatedAttribute==='href'||animatedAttribute==='target'||animatedAttribute==='src')return false;
      pending.push({node:child,depth:depth+1});
      return true;
    });
  }
  return true;
}

export function conversationHtmlPreview(source:string) {
  if(source.length>256*1024)return null;
  // Parse without a browsing context so references cannot load while the
  // document is being prepared for the sandbox.
  const document=parse(source);
  const root=document.childNodes.find(node=>tree.isElementNode(node)&&node.tagName==='html');
  if(!root||!tree.isElementNode(root)||!cleanDocument(root))return null;
  const head=root.childNodes.find(node=>tree.isElementNode(node)&&node.tagName==='head');
  if(!head||!tree.isElementNode(head))return null;

  const title=head.childNodes.find(node=>tree.isElementNode(node)&&node.tagName==='title');
  const titleText=title&&tree.isElementNode(title)?title.childNodes.filter(tree.isTextNode).map(node=>node.value).join('').trim().slice(0,120):'';
  const policy=tree.createElement('meta',html.NS.HTML,[
    {name:'http-equiv',value:'Content-Security-Policy'},
    {name:'content',value:previewPolicy},
  ]);
  if(head.childNodes.length)tree.insertBefore(head,policy,head.childNodes[0]);
  else tree.appendChild(head,policy);
  tree.setDocumentType(document,'html','','');
  return {srcDoc:serialize(document),title:titleText?`网页预览 · ${titleText}`:'网页预览'};
}

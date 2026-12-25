import React from 'react';
import {AbsoluteFill, Composition, registerRoot, useCurrentFrame, interpolate, Easing} from 'remotion';
type Props={frames:string[],portrait:boolean};
const Film:React.FC<Props>=({frames})=>{
 const f=useCurrentFrame(), i=Math.min(3,Math.floor(f/48)), q=f%48;
 const scale=interpolate(q,[0,48],[1.01,1.065],{extrapolateRight:'clamp'});
 const a=interpolate(q,[0,8,44,48],[0,1,1,0.35],{extrapolateRight:'clamp',easing:Easing.inOut(Easing.quad)});
 return <AbsoluteFill style={{background:'#101116',overflow:'hidden'}}>
 <AbsoluteFill style={{transform:'scale('+scale+')',opacity:a}}><div style={{width:'100%',height:'100%'}} dangerouslySetInnerHTML={{__html:frames[i]}}/></AbsoluteFill>
 <div style={{position:'absolute',left:'5%',right:'5%',bottom:'4%',display:'flex',gap:8}}>{[0,1,2,3].map(n=><div key={n} style={{height:4,flex:1,background:'#343740'}}><div style={{height:4,width:(n<i?100:n===i?q/48*100:0)+'%',background:'#F2A93B'}}/></div>)}</div>
 </AbsoluteFill>
};
const Root=()=> <Composition id="Pilot" component={Film} durationInFrames={192} fps={24} width={960} height={540} defaultProps={{frames:[],portrait:false}} calculateMetadata={({props})=>({width:props.portrait?540:960,height:props.portrait?960:540})}/>;
registerRoot(Root);

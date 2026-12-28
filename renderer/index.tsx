import React from 'react';
import {AbsoluteFill, Composition, registerRoot, useCurrentFrame, interpolate, Easing} from 'remotion';
import {MotionScene, MotionProps} from './MotionScene';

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

const Root=()=> (
 <>
  <Composition id="Pilot" component={Film} durationInFrames={192} fps={24} width={960} height={540} defaultProps={{frames:[],portrait:false}} calculateMetadata={({props})=>({width:props.portrait?540:960,height:props.portrait?960:540})}/>
  <Composition
    id="MotionFull"
    component={MotionScene}
    durationInFrames={96}
    fps={24}
    width={1280}
    height={720}
    defaultProps={{mode:'full_scene',preset:'opening_intro',title:'LASTCORE ECOSYSTEM',subtitle:'THE FUTURE WE BUILD',accentColor:'#F5C451',secondaryColor:'#22D3EE',refId:'',durationInFrames:96,portrait:false}}
    calculateMetadata={({props}: {props: MotionProps})=>({
      durationInFrames: Math.max(24, Number(props.durationInFrames || 96)),
      width: props.portrait ? 720 : 1280,
      height: props.portrait ? 1280 : 720,
    })}
  />
  <Composition
    id="MotionOverlay"
    component={MotionScene}
    durationInFrames={96}
    fps={24}
    width={1280}
    height={720}
    defaultProps={{mode:'overlay',preset:'animated_typography',title:'LASTCORE ECOSYSTEM',subtitle:'',accentColor:'#F5C451',secondaryColor:'#22D3EE',refId:'',durationInFrames:96,portrait:false}}
    calculateMetadata={({props}: {props: MotionProps})=>({
      durationInFrames: Math.max(24, Number(props.durationInFrames || 96)),
      width: props.portrait ? 720 : 1280,
      height: props.portrait ? 1280 : 720,
    })}
  />
 </>
);
registerRoot(Root);

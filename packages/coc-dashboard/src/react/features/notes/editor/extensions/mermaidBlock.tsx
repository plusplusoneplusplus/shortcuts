/** The note editor's diagram block: tiptap-react's own, plus the "Run code" button for diagrams that hold code. */
import { useRef } from 'react';
import { NodeViewWrapper, ReactNodeViewRenderer, type NodeViewProps } from '@tiptap/react';
import { MermaidBlock as BaseMermaidBlock, MermaidBlockView } from '@plusplusoneplusplus/tiptap-react/mermaid';
import { RunCode } from '../../../../shared/run-code/RunCode';

function RunnableMermaidBlockView(props: NodeViewProps) {
    const pictureRef = useRef<HTMLDivElement>(null);
    return (
        <NodeViewWrapper>
            <div ref={pictureRef}><MermaidBlockView {...props} /></div>
            <RunCode kind="mermaid" source={props.node.attrs.code} picture={() => pictureRef.current} />
        </NodeViewWrapper>
    );
}

export const MermaidBlock = BaseMermaidBlock.extend({
    addNodeView() {
        return ReactNodeViewRenderer(RunnableMermaidBlockView);
    },
});

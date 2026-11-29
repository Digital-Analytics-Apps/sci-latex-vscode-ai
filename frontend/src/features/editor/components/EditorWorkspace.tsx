import { useMemo, useState } from 'react';
import Box from '@mui/material/Box';
import Typography from '@mui/material/Typography';
import { ResizableSplitLayout } from '../../../components/common/ResizableSplitLayout';
import { API_BASE } from '../../../constants/api.constants';
import { useColorMode } from '../../../theme';
import { useCollabEditor } from '../context/CollabEditorContext';
import { useProjectFilesQuery } from '../hooks/useProjectFilesQuery';
import { DocumentSnapshot } from '../types/collab.types';
import { ActiveSidebarPanel, ActivityRail } from './ActivityRail';
import { CodeMirrorEditor, EditorLineLayoutInfo } from './CodeMirrorEditor';
import { EditorDiffViewer } from './EditorDiffViewer';
import { EditorTabBar } from './EditorTabBar';
import { FileTreeSidebar } from './FileTreeSidebar';
import { HistorySidebar } from './HistorySidebar';
import { PdfPreview } from './PdfPreview';
import { ReviewSidebar } from './ReviewSidebar';
import { SettingsModal } from './SettingsModal';

export function EditorWorkspace() {
  const { mode: themeMode, toggleColorMode } = useColorMode();
  const {
    documentId,
    documentData,
    userId,
    userName,
    collabVersion,
    collabEpoch,
    handlePushCollabUpdates,
    handlePullUpdates,
    handleDocContentChange,
    collaborators,
    activeFileRemoteCursors,
    activeEditor,
    saveStatus,
    lastSavedAt,
    isConnected,
    isOnline,
    isSynced,
    snapshots,
    operations,
    activeFile,
    setActiveFile,
    openTabs,
    fileContents,
    settings,
    updateSettings,
    layoutMode,
    setLayoutMode,
    showHistory,
    setShowHistory,
    showReview,
    setShowReview,
    showSettings,
    setShowSettings,
    comments,
    activeCommentId,
    setActiveCommentId,
    isReviewer,
    pdfBlobUrl,
    isCompiling,
    compileError,
    lastCompiledAt,
    recompile,
    handleCursorMove,
    handleOpenFile,
    handleCloseTab,
    handleInsertSnippet,
    handleAddComment,
    handleReplyComment,
    handleResolveComment,
    handleDeleteComment,
    handleManualFlush,
    handleRestoreSnapshot,
    isFlushing,
    setHistoryStatus,
    registerEditorActions,
    registerCollabUpdatesListener,
    registerResyncListener,
    handleBackgroundFileContentChange,
    requestReconcile,
  } = useCollabEditor();

  const [activeSidebarPanel, setActiveSidebarPanel] = useState<ActiveSidebarPanel>('files');
  const [lineLayoutInfo, setLineLayoutInfo] = useState<EditorLineLayoutInfo | null>(null);
  const [pendingCommentSelection, setPendingCommentSelection] = useState<{
    from: number;
    to: number;
    selectedText: string;
  } | null>(null);
  const [diffSnapshot, setDiffSnapshot] = useState<DocumentSnapshot | null>(null);
  const { data: projectFiles = [] } = useProjectFilesQuery(documentId);

  const bibContent = useMemo(
    () =>
      projectFiles
        .filter((f) => f.type === 'bib' || f.name.endsWith('.bib'))
        .map((f) => fileContents[f.name] ?? f.content ?? '')
        .filter(Boolean)
        .join('\n'),
    [projectFiles, fileContents]
  );

  const isMainFile = activeFile === (documentData?.mainEntryPath || 'main.tex');

  if (!documentData || !isSynced) {
    return (
      <Box
        sx={{
          display: 'flex',
          height: '100%',
          alignItems: 'center',
          justifyContent: 'center',
          backgroundColor: 'background.default',
          color: 'text.secondary',
        }}
      >
        <Typography variant="body2">Sincronizando documento colaborativo...</Typography>
      </Box>
    );
  }

  const currentEditorContent = isMainFile ? documentData.content : (fileContents[activeFile] ?? '');
  const currentUserColor = collaborators.find((c) => c.userId === userId)?.color;
  const currentSaveStatus: 'synced' | 'saving' | 'offline' = !isConnected
    ? 'offline'
    : saveStatus === 'synced'
      ? 'synced'
      : 'saving';

  const handleCommentSelectionRequest = (
    from: number,
    to: number,
    selectedText: string,
    content?: string
  ) => {
    if (content && content.trim()) {
      handleAddComment(content.trim(), { from, to, selectedText });
      setShowReview(true);
    } else {
      setPendingCommentSelection({ from, to, selectedText });
      setShowReview(true);
    }
  };

  return (
    <Box
      className="ide-redesign-inner"
      sx={{
        flex: 1,
        display: 'flex',
        overflow: 'hidden',
        position: 'relative',
        backgroundColor: 'background.default',
      }}
    >
      <ActivityRail
        activePanel={activeSidebarPanel}
        onSelectPanel={(panel: ActiveSidebarPanel) => {
          setActiveSidebarPanel(panel);
          if (panel === 'history') setShowHistory(true);
          if (panel === 'review') setShowReview((prev) => !prev);
        }}
        themeMode={themeMode}
        onToggleTheme={toggleColorMode}
        onOpenSettings={() => setShowSettings(true)}
        snapshotsCount={snapshots.length}
        commentsCount={comments.filter((c) => c.status === 'open').length}
        uiLanguage={settings.uiLanguage}
      />

      {activeSidebarPanel === 'files' && (
        <FileTreeSidebar
          documentId={documentId}
          apiBase={API_BASE}
          activeFile={activeFile}
          mainEntryPath={documentData.mainEntryPath}
          onSelectFile={setActiveFile}
          onOpenFile={handleOpenFile}
          onClose={() => setActiveSidebarPanel(null)}
          documentContent={documentData.content}
          onInsertSnippet={handleInsertSnippet}
        />
      )}

      <Box
        component="main"
        sx={{
          flex: 1,
          display: 'flex',
          overflow: 'hidden',
          backgroundColor: 'background.default',
        }}
      >
        <ResizableSplitLayout
          mode={
            layoutMode === 'split' ? 'split' : layoutMode === 'editor' ? 'primary' : 'secondary'
          }
          storageKey="overleaf-editor-pdf-split-ratio"
          defaultRatio={50}
          minPrimaryRatio={20}
          minSecondaryRatio={20}
          toggleTooltip={
            layoutMode === 'split' ? 'Ocultar visualizador PDF' : 'Expandir para tela cheia'
          }
          onToggleSecondary={() => {
            if (layoutMode === 'split') {
              setLayoutMode('editor');
            } else {
              setLayoutMode('split');
            }
          }}
          primary={
            <Box
              sx={{
                flex: 1,
                display: 'flex',
                flexDirection: 'column',
                overflow: 'hidden',
                width: '100%',
                height: '100%',
              }}
            >
              <EditorTabBar
                openTabs={openTabs}
                activeFile={activeFile}
                onSelectTab={setActiveFile}
                onCloseTab={handleCloseTab}
                saveStatus={currentSaveStatus}
                lastSavedAt={lastSavedAt}
              />

              <Box sx={{ flex: 1, display: 'flex', overflow: 'hidden' }}>
                {showReview && (
                  <ReviewSidebar
                    comments={comments}
                    activeCommentId={activeCommentId}
                    currentFile={activeFile}
                    currentUserId={userId}
                    currentUserName={userName}
                    currentUserColor={currentUserColor || '#059669'}
                    selectedText={pendingCommentSelection?.selectedText}
                    lineLayoutInfo={lineLayoutInfo}
                    onSelectComment={setActiveCommentId}
                    onAddComment={handleAddComment}
                    onReplyComment={handleReplyComment}
                    onResolveComment={handleResolveComment}
                    onDeleteComment={handleDeleteComment}
                    onClose={() => setShowReview(false)}
                  />
                )}

                <Box sx={{ flex: 1, overflow: 'hidden', height: '100%' }}>
                  <CodeMirrorEditor
                    key={documentId}
                    content={currentEditorContent}
                    collabVersion={collabVersion}
                    collabEpoch={collabEpoch}
                    isConnected={isConnected}
                    activeFile={activeFile}
                    onPushCollabUpdates={handlePushCollabUpdates}
                    onPullUpdates={handlePullUpdates}
                    onRequestReconcile={requestReconcile}
                    onDocContentChange={handleDocContentChange}
                    saveStatus={saveStatus}
                    lastSavedAt={lastSavedAt}
                    remoteCursors={activeFileRemoteCursors}
                    activeEditor={activeEditor}
                    currentUserColor={currentUserColor}
                    currentUserName={userName}
                    theme={themeMode}
                    bibContent={bibContent}
                    compileError={compileError}
                    settings={settings}
                    comments={comments}
                    activeCommentId={activeCommentId}
                    onSelectComment={setActiveCommentId}
                    onRequestAddComment={handleCommentSelectionRequest}
                    onLinePositionsChange={setLineLayoutInfo}
                    onCursorMove={handleCursorMove}
                    onHistoryChange={setHistoryStatus}
                    onRegisterActions={registerEditorActions}
                    onRegisterCollabUpdatesListener={registerCollabUpdatesListener}
                    onRegisterResyncListener={registerResyncListener}
                    onBackgroundFileContentChange={handleBackgroundFileContentChange}
                    readOnly={isReviewer || !isOnline}
                  />
                </Box>
              </Box>
            </Box>
          }
          secondary={
            <Box
              sx={{
                flex: 1,
                display: 'flex',
                flexDirection: 'column',
                overflow: 'hidden',
                width: '100%',
                height: '100%',
                backgroundColor: 'background.paper',
              }}
            >
              <PdfPreview
                pdfBlobUrl={pdfBlobUrl}
                isCompiling={isCompiling}
                compileError={compileError}
                lastCompiledAt={lastCompiledAt}
                themeMode={themeMode}
                invertPdfDark={settings.invertPdfDark}
                engine={settings.engine}
                uiLanguage={settings.uiLanguage}
                onRecompile={recompile}
                isOnline={isOnline}
              />
            </Box>
          }
        />
      </Box>

      {showHistory && (
        <HistorySidebar
          documentId={documentId}
          snapshots={snapshots}
          operations={operations}
          onManualFlush={handleManualFlush}
          isFlushing={isFlushing}
          onCompareSnapshot={setDiffSnapshot}
        />
      )}

      <SettingsModal
        open={showSettings}
        onClose={() => setShowSettings(false)}
        settings={settings}
        onUpdateSettings={updateSettings}
      />
      <EditorDiffViewer
        open={Boolean(diffSnapshot)}
        snapshot={diffSnapshot}
        currentContent={documentData.content}
        themeMode={themeMode}
        onClose={() => setDiffSnapshot(null)}
        onRestoreVersion={(snap) => {
          handleRestoreSnapshot(snap.id);
          setDiffSnapshot(null);
        }}
      />
    </Box>
  );
}

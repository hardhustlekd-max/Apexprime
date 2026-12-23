import React, { ErrorInfo, ReactNode } from 'react';
import { AlertTriangle } from 'lucide-react';
import { Button, Card, ConfirmModal } from './ui/index.js';
import { clearWorkspacePersistence } from '../core/workspacePersistence.js';

interface Props {
  children: ReactNode;
}

interface State {
  hasError: boolean;
  error: Error | null;
  errorInfo: ErrorInfo | null;
  isConfirmingResetCache: boolean;
}

export class ErrorBoundary extends React.Component<Props, State> {
  public override state: State = {
    hasError: false,
    error: null,
    errorInfo: null,
    isConfirmingResetCache: false,
  };

  public static getDerivedStateFromError(error: Error): Partial<State> {
    return { hasError: true, error, errorInfo: null };
  }

  public override componentDidCatch(error: Error, errorInfo: ErrorInfo) {
    console.error('Uncaught error caught by ErrorBoundary:', error, errorInfo);
    this.setState({ errorInfo });
  }

  private handleReload = () => {
    window.location.reload();
  };

  private handleResetCache = () => {
    try {
      clearWorkspacePersistence();
      localStorage.clear();
      sessionStorage.clear();
    } catch {
      // Ignore storage clear issues
    }
    window.location.href = '/';
  };

  public override render() {
    if (this.state.hasError) {
      return (
        <div className="relative overflow-hidden min-h-screen bg-theme-bg text-theme-main flex items-center justify-center p-3.5 font-sans">
          <div aria-hidden="true" className="ambient-backdrop" />
          <Card radius="2xl" padding="none" className="relative z-10 max-w-md w-full shadow-theme-md overflow-hidden">
            <div className="min-h-[2.375rem] px-3.5 pt-3 pb-2 bg-theme-card-elevated flex items-center gap-2.5">
              <AlertTriangle className="w-5 h-5 text-theme-primary shrink-0" />
              <div className="min-w-0">
                <h2 className="text-lg font-semibold text-theme-main tracking-[-0.015em]">
                  Application Error
                </h2>
              </div>
            </div>

            <div className="p-3.5 space-y-3">
              <div className="bg-theme-subtle rounded-xl p-3 text-sm text-theme-sub overflow-auto max-h-32 tabular-nums">
                <p className="text-theme-danger font-medium mb-1">
                  {this.state.error?.name || 'Error'}: {this.state.error?.message || 'Unknown render error'}
                </p>
                {this.state.errorInfo?.componentStack && (
                  <pre className="text-xs font-normal text-theme-dim whitespace-pre-wrap">
                    {this.state.errorInfo.componentStack.slice(0, 300)}
                  </pre>
                )}
              </div>

              <div className="flex flex-col gap-2">
                <Button variant="primary" size="md" fullWidth onClick={this.handleReload}>
                  <span>Reload Application</span>
                </Button>

                <Button
                  variant="secondary"
                  size="md"
                  fullWidth
                  onClick={() => this.setState({ isConfirmingResetCache: true })}
                >
                  <span>Clear Cache &amp; Reset Application State</span>
                </Button>
              </div>
            </div>
          </Card>

          <ConfirmModal
            isOpen={this.state.isConfirmingResetCache}
            onClose={() => this.setState({ isConfirmingResetCache: false })}
            onConfirm={this.handleResetCache}
            title="Clear Cache & Reset State"
            variant="danger"
            confirmLabel="Clear & Reload"
            message="This will clear local browser caches and saved UI preferences, then reload the application."
          />
        </div>
      );
    }

    return this.props.children;
  }
}

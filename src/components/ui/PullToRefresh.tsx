import React from 'react';
import ReactSimplePullToRefresh from 'react-simple-pull-to-refresh';

export interface PullToRefreshProps {
  onRefresh: () => Promise<any>;
  children: React.ReactElement;
  pullingContent?: React.ReactElement | string;
  refreshingContent?: React.ReactElement | string;
  isPullable?: boolean;
  canFetchMore?: boolean;
  onFetchMore?: () => Promise<any>;
  pullDownThreshold?: number;
  fetchMoreThreshold?: number;
  maxPullDownDistance?: number;
  resistance?: number;
  backgroundColor?: string;
  className?: string;
}

export const PullToRefresh: React.FC<PullToRefreshProps> = ({
  children,
  pullingContent = '',
  refreshingContent = '',
  ...rest
}) => {
  return (
    <ReactSimplePullToRefresh
      pullingContent={pullingContent as any}
      refreshingContent={refreshingContent as any}
      {...rest}
    >
      {children as any}
    </ReactSimplePullToRefresh>
  );
};

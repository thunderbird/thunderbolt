/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { Trans, useLingui } from '@lingui/react/macro'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { SettingsNoResults } from '@/components/settings/settings-empty-state'
import { EmptyState } from '@/components/ui/empty-state'
import { PageCreateAction, pageCreateActionClearanceClass } from '@/components/ui/page-create-action'
import { PageHeader } from '@/components/ui/page-header'
import { PageSearch } from '@/components/ui/page-search'
import { Skeleton } from '@/components/ui/skeleton'
import { useDatabase } from '@/contexts'
import { createTask, deleteTask, getIncompleteTasks, getIncompleteTasksCount, updateTask } from '@/dal'
import { verticalAxisModifiers } from '@/lib/dnd'
import { trackEvent } from '@/lib/posthog'
import { cn } from '@/lib/utils'
import type { Task } from '@/types'
import type { DropAnimation } from '@dnd-kit/core'
import {
  closestCenter,
  DndContext,
  type DragEndEvent,
  DragOverlay,
  type DragStartEvent,
  KeyboardSensor,
  PointerSensor,
  useSensor,
  useSensors,
} from '@dnd-kit/core'
import {
  arrayMove,
  SortableContext,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from '@dnd-kit/sortable'
import { CSS } from '@dnd-kit/utilities'
import { useMutation } from '@tanstack/react-query'
import { useQuery } from '@powersync/tanstack-react-query'
import { toCompilableQuery } from '@powersync/drizzle-driver'
import { CheckCircle2, GripVertical, Plus } from 'lucide-react'
import {
  type KeyboardEvent,
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from 'react'
import { v7 as uuidv7 } from 'uuid'

const taskDropAnimation: DropAnimation = {
  duration: 80,
  easing: 'ease-out',
}

/**
 * Whether the referenced element's content overflows horizontally — i.e. the
 * CSS `truncate` ellipsis is active. Remeasured when the text changes and on
 * element resizes, so the hover overlay only appears when it adds information.
 */
const useIsTruncated = (text: string) => {
  const ref = useRef<HTMLSpanElement>(null)
  const [isTruncated, setIsTruncated] = useState(false)
  useLayoutEffect(() => {
    const element = ref.current
    if (!element) {
      return
    }
    const measure = () => setIsTruncated(element.scrollWidth > element.clientWidth)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [text])
  return { ref, isTruncated }
}

export type TaskListItem = Pick<Task, 'id' | 'item' | 'order' | 'isComplete'>

// Task Item Component - Memoized for performance
type TaskItemProps = {
  task: TaskListItem
  isCompleting: boolean
  isPending?: boolean
  onComplete: (id: string) => void
  onEdit: (id: string, value: string) => void
  onDelete: (id: string) => void
}

const TaskItem = memo(({ task, isCompleting, isPending = false, onComplete, onEdit, onDelete }: TaskItemProps) => {
  const { t } = useLingui()
  const taskItem = task.item
  const [isEditing, setIsEditing] = useState(false)
  const [editValue, setEditValue] = useState(task.item)
  const inputRef = useRef<HTMLInputElement>(null)
  const { ref: taskTextRef, isTruncated } = useIsTruncated(task.item)
  const interactionsDisabled = isEditing || isCompleting || isPending

  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: task.id,
    disabled: interactionsDisabled,
  })

  const style = {
    transform: CSS.Transform.toString(transform),
    transition: transition ? transition.replace(/transform \d+ms/, 'transform 20ms') : undefined,
  }

  const handleStartEdit = useCallback(() => {
    setIsEditing(true)
    setEditValue(task.item)
    // Focus will be handled by useEffect
  }, [task.item])

  const handleSaveEdit = useCallback(() => {
    const trimmed = editValue.trim()
    if (trimmed && trimmed !== task.item) {
      onEdit(task.id, trimmed)
    } else if (!trimmed) {
      onDelete(task.id)
    }
    setIsEditing(false)
  }, [editValue, task.id, task.item, onEdit, onDelete])

  const handleCancelEdit = useCallback(() => {
    setEditValue(task.item)
    setIsEditing(false)
  }, [task.item])

  const handleKeyDown = useCallback(
    (e: KeyboardEvent) => {
      if (e.key === 'Enter') {
        e.preventDefault()
        handleSaveEdit()
      } else if (e.key === 'Escape') {
        e.preventDefault()
        handleCancelEdit()
      }
    },
    [handleSaveEdit, handleCancelEdit],
  )

  // Focus input when editing starts
  useEffect(() => {
    if (isEditing && inputRef.current) {
      inputRef.current.focus()
      inputRef.current.select()
    }
  }, [isEditing])

  return (
    <div
      ref={setNodeRef}
      data-task-id={task.id}
      data-pending={isPending ? '' : undefined}
      style={{
        ...style,
        opacity: isCompleting ? 0 : isDragging ? 0.5 : 1,
        transition: isCompleting
          ? 'opacity 1s ease-out'
          : isDragging
            ? 'opacity 0.2s ease'
            : style.transition || 'transform 20ms ease-out',
      }}
      className={cn(
        'group relative flex items-center gap-3 rounded-lg bg-background px-3 py-2',
        'hover:bg-muted/50 transition-colors',
        isDragging ? 'z-20 shadow-lg' : 'hover:z-10 focus-within:z-10',
      )}
    >
      {isPending ? (
        <div aria-hidden className="h-6 w-6 p-1" />
      ) : (
        <button
          className={cn(
            'touch-none p-1 text-muted-foreground',
            'hover:text-foreground transition-colors',
            'cursor-grab active:cursor-grabbing',
            interactionsDisabled && 'opacity-50 cursor-not-allowed',
          )}
          {...attributes}
          {...listeners}
          disabled={interactionsDisabled}
        >
          <GripVertical className="h-4 w-4" />
        </button>
      )}

      <div className="flex-1 min-w-0">
        {isEditing ? (
          <input
            ref={inputRef}
            value={editValue}
            onChange={(e) => setEditValue(e.target.value)}
            onBlur={handleSaveEdit}
            onKeyDown={handleKeyDown}
            className={cn(
              'w-full bg-transparent text-sm leading-5',
              'max-md:text-[length:var(--font-size-body)]',
              'border-0 border-b border-primary',
              'p-0 m-0',
              'focus:outline-none focus:ring-0',
              'placeholder:text-muted-foreground',
            )}
            style={{ height: '20px' }} // Match button height exactly
          />
        ) : (
          <button
            onClick={handleStartEdit}
            disabled={isCompleting || isPending}
            className={cn(
              'group/task-text relative block h-5 w-full select-none text-left text-sm leading-5',
              'p-0 m-0',
              'transition-all duration-300',
              isCompleting && 'line-through text-muted-foreground',
            )}
          >
            <span ref={taskTextRef} className="block truncate">
              {task.item}
            </span>
            {/* The full-text overlay only adds information when the row text is
                actually ellipsized. */}
            {isTruncated && (
              <span
                aria-hidden
                className="pointer-events-none absolute inset-x-0 top-0 z-20 hidden whitespace-normal rounded-lg border bg-popover px-2 py-1.5 text-popover-foreground shadow-lg group-hover/task-text:block group-active/task-text:block group-focus-visible/task-text:block"
              >
                {task.item}
              </span>
            )}
          </button>
        )}
      </div>

      <Checkbox
        aria-label={t`Complete ${taskItem}`}
        checked={isCompleting}
        disabled={interactionsDisabled}
        onCheckedChange={(checked) => {
          if (checked) {
            onComplete(task.id)
          }
        }}
      />
    </div>
  )
})

TaskItem.displayName = 'TaskItem'

// New Task Input Component
type NewTaskInputProps = {
  onAdd: (value: string) => void
  onCancel: () => void
}

const NewTaskInput = ({ onAdd, onCancel }: NewTaskInputProps) => {
  const { t } = useLingui()
  const [value, setValue] = useState('')
  const inputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    inputRef.current?.focus()
  }, [])

  const handleSubmit = () => {
    const trimmed = value.trim()
    if (trimmed) {
      onAdd(trimmed)
      setValue('')
    } else {
      onCancel()
    }
  }

  const handleKeyDown = (e: KeyboardEvent) => {
    if (e.key === 'Enter') {
      e.preventDefault()
      handleSubmit()
    } else if (e.key === 'Escape') {
      e.preventDefault()
      onCancel()
    }
  }

  return (
    <div
      data-slot="new-task-input"
      className="flex items-center gap-3 rounded-lg bg-background px-3 py-2 hover:bg-muted/50"
    >
      <div className="w-6 h-6 p-1" /> {/* Spacer for drag handle */}
      <div className="flex-1 min-w-0">
        <input
          ref={inputRef}
          value={value}
          onChange={(e) => setValue(e.target.value)}
          onBlur={handleSubmit}
          onKeyDown={handleKeyDown}
          placeholder={t`Add a new task…`}
          className="w-full bg-transparent text-sm max-md:text-[length:var(--font-size-body)] leading-5 p-0 m-0 focus:outline-none"
          style={{ height: '20px' }}
        />
      </div>
      <Checkbox aria-label={t`Complete new task`} disabled />
    </div>
  )
}

type TasksPageState = {
  isAddingNew: boolean
  completingTasks: Set<string>
  activeId: string | null
  optimisticOrder: string[]
  searchQuery: string
  optimisticTask: TaskListItem | null
}

type TasksPageAction =
  | { type: 'START_ADD' }
  | { type: 'CANCEL_ADD' }
  | { type: 'SUBMIT_ADD'; task: TaskListItem }
  | { type: 'ADD_FAILED'; id: string }
  | { type: 'ADD_RECONCILED'; id: string }
  | { type: 'SEARCH_CHANGED'; query: string }
  | { type: 'COMPLETE_STARTED'; id: string }
  | { type: 'COMPLETE_FINISHED'; id: string }
  | { type: 'DRAG_STARTED'; id: string }
  | { type: 'DRAG_ENDED' }
  | { type: 'ORDER_CHANGED'; order: string[] }
  | { type: 'ORDER_RESET' }

/** Normalizes task search once so optimistic and database filtering stay aligned. */
export const normalizeTaskSearchQuery = (query: string) => query.trim()

export const initialTasksPageState: TasksPageState = {
  isAddingNew: false,
  completingTasks: new Set(),
  activeId: null,
  optimisticOrder: [],
  searchQuery: '',
  optimisticTask: null,
}

/** Applies task-list interaction state transitions without coupling them to the database. */
export const tasksPageReducer = (state: TasksPageState, action: TasksPageAction): TasksPageState => {
  switch (action.type) {
    case 'START_ADD':
      return { ...state, isAddingNew: true }
    case 'CANCEL_ADD':
      return { ...state, isAddingNew: false }
    case 'SUBMIT_ADD':
      return { ...state, isAddingNew: false, optimisticTask: action.task }
    case 'ADD_FAILED':
    case 'ADD_RECONCILED':
      return state.optimisticTask?.id === action.id ? { ...state, optimisticTask: null } : state
    case 'SEARCH_CHANGED':
      return { ...state, searchQuery: normalizeTaskSearchQuery(action.query) }
    case 'COMPLETE_STARTED':
      return { ...state, completingTasks: new Set(state.completingTasks).add(action.id) }
    case 'COMPLETE_FINISHED': {
      const completingTasks = new Set(state.completingTasks)
      completingTasks.delete(action.id)
      return { ...state, completingTasks }
    }
    case 'DRAG_STARTED':
      return { ...state, activeId: action.id }
    case 'DRAG_ENDED':
      return { ...state, activeId: null }
    case 'ORDER_CHANGED':
      return { ...state, optimisticOrder: action.order }
    case 'ORDER_RESET':
      return { ...state, optimisticOrder: [] }
  }
}

/** Keeps a submitted task visible until the reactive query contains the same row. */
export const getVisibleOptimisticTask = (
  optimisticTask: TaskListItem | null,
  tasks: TaskListItem[],
  searchQuery: string,
): TaskListItem | null => {
  if (!optimisticTask || tasks.some((task) => task.id === optimisticTask.id)) {
    return null
  }
  const query = normalizeTaskSearchQuery(searchQuery).toLowerCase()
  return !query || optimisticTask.item.toLowerCase().includes(query) ? optimisticTask : null
}

const useTasksPageState = () => {
  const db = useDatabase()

  const [state, dispatch] = useReducer(tasksPageReducer, initialTasksPageState)
  const { isAddingNew, completingTasks, activeId, optimisticOrder, searchQuery, optimisticTask } = state

  const handleSearch = useCallback((value: string) => {
    const query = normalizeTaskSearchQuery(value)
    dispatch({ type: 'SEARCH_CHANGED', query })
    if (query) {
      trackEvent('task_search', { query_length: query.length })
    }
  }, [])
  const startAddingTask = useCallback(() => dispatch({ type: 'START_ADD' }), [])
  const cancelAddingTask = useCallback(() => dispatch({ type: 'CANCEL_ADD' }), [])

  // Drag and drop sensors
  const sensors = useSensors(
    useSensor(PointerSensor, {
      activationConstraint: {
        distance: 8,
      },
    }),
    useSensor(KeyboardSensor, {
      coordinateGetter: sortableKeyboardCoordinates,
    }),
  )

  // Fetch tasks via PowerSync for reactive/live updates
  const {
    data: tasks = [],
    isLoading,
    isPlaceholderData,
  } = useQuery({
    queryKey: ['tasks', searchQuery],
    query: toCompilableQuery(getIncompleteTasks(db, searchQuery)),
    placeholderData: (previousData) => previousData,
  })

  if (optimisticTask && tasks.some((task) => task.id === optimisticTask.id)) {
    dispatch({ type: 'ADD_RECONCILED', id: optimisticTask.id })
  }

  // Reset optimistic order when tasks change significantly (render-time check)
  if (!activeId && optimisticOrder.length > 0 && optimisticOrder.length !== tasks.length) {
    dispatch({ type: 'ORDER_RESET' })
  }

  // Create ordered tasks
  const orderedTasks = useMemo(() => {
    // If we have an optimistic order and it matches the task count, use it
    if (optimisticOrder.length > 0 && optimisticOrder.length === tasks.length) {
      const taskMap = new Map(tasks.map((t) => [t.id, t]))
      return optimisticOrder.map((id) => taskMap.get(id)).filter((t): t is Task => t !== undefined)
    }
    // Otherwise, use the original task order
    return tasks
  }, [tasks, optimisticOrder])

  // Count total tasks (query returns [{ count }])
  const { data: countResult } = useQuery({
    queryKey: ['tasks', 'count'],
    query: toCompilableQuery(getIncompleteTasksCount(db)),
  })
  const totalCount = countResult?.[0]?.count ?? 0

  // Mutations
  const addTaskMutation = useMutation({
    mutationFn: async (task: TaskListItem) => {
      await createTask(db, task)
    },
    onSuccess: (_, task) => {
      trackEvent('task_add', { task_length: task.item.length })
    },
    onError: (_, task) => {
      dispatch({ type: 'ADD_FAILED', id: task.id })
    },
  })

  const updateTaskMutation = useMutation({
    mutationFn: async ({ id, item }: { id: string; item: string }) => {
      await updateTask(db, id, { item })
    },
    onSuccess: (_, values) => {
      trackEvent('task_update_text', { task_id: values.id, new_length: values.item.length })
    },
  })

  const deleteTaskMutation = useMutation({
    mutationFn: (id: string) => deleteTask(db, id),
  })

  const updateOrderMutation = useMutation({
    mutationFn: async (updates: { id: string; order: number }[]) => {
      await Promise.all(updates.map(({ id, order }) => updateTask(db, id, { order })))
    },
    onSuccess: (_, updates) => {
      trackEvent('task_reorder', {
        moved_task_id: updates[0].id,
        total_tasks: updates.length,
      })
    },
  })

  const completeTaskMutation = useMutation({
    mutationFn: async (id: string) => {
      await updateTask(db, id, { isComplete: 1 })
    },
    onSuccess: (_, id) => {
      trackEvent('task_mark_complete', { task_id: id })
    },
  })

  // Handlers
  const handleAddTask = useCallback(
    (item: string) => {
      const order = tasks.length > 0 ? Math.min(...tasks.map((task) => task.order)) - 100 : 1000
      const task: TaskListItem = {
        id: uuidv7(),
        item,
        order,
        isComplete: 0,
      }
      dispatch({ type: 'SUBMIT_ADD', task })
      addTaskMutation.mutate(task)
    },
    [addTaskMutation, tasks],
  )

  const handleEditTask = useCallback(
    (id: string, item: string) => {
      updateTaskMutation.mutate({ id, item })
    },
    [updateTaskMutation],
  )

  const handleDeleteTask = useCallback(
    (id: string) => {
      deleteTaskMutation.mutate(id)
    },
    [deleteTaskMutation],
  )

  const handleCompleteTask = useCallback(
    (id: string) => {
      dispatch({ type: 'COMPLETE_STARTED', id })

      setTimeout(() => {
        completeTaskMutation.mutate(id)
        dispatch({ type: 'COMPLETE_FINISHED', id })
      }, 1000)
    },
    [completeTaskMutation],
  )

  const handleDragStart = useCallback((event: DragStartEvent) => {
    dispatch({ type: 'DRAG_STARTED', id: event.active.id as string })
  }, [])

  const handleDragEnd = useCallback(
    (event: DragEndEvent) => {
      const { active, over } = event

      if (over && active.id !== over.id) {
        // Use current tasks order if optimistic order is empty
        const currentOrder = optimisticOrder.length > 0 ? optimisticOrder : tasks.map((t) => t.id)
        const oldIndex = currentOrder.indexOf(active.id as string)
        const newIndex = currentOrder.indexOf(over.id as string)

        if (oldIndex !== -1 && newIndex !== -1) {
          const newOrder = arrayMove(currentOrder, oldIndex, newIndex)
          dispatch({ type: 'ORDER_CHANGED', order: newOrder })

          // Calculate order updates
          const updates: { id: string; order: number }[] = []
          const taskMap = new Map(tasks.map((t) => [t.id, t]))

          for (let i = Math.min(oldIndex, newIndex); i <= Math.max(oldIndex, newIndex); i++) {
            const taskId = newOrder[i]
            const task = taskMap.get(taskId)
            if (!task) {
              continue
            }

            let order: number
            if (i === 0) {
              const next = taskMap.get(newOrder[1])
              order = next ? next.order - 100 : 0
            } else if (i === newOrder.length - 1) {
              const prev = taskMap.get(newOrder[i - 1])
              order = prev ? prev.order + 100 : 1000
            } else {
              const prev = taskMap.get(newOrder[i - 1])
              const next = taskMap.get(newOrder[i + 1])
              order = prev && next ? (prev.order + next.order) / 2 : i * 100
            }

            updates.push({ id: taskId, order })
          }

          if (updates.length > 0) {
            updateOrderMutation.mutate(updates)
          }
        }
      }

      dispatch({ type: 'DRAG_ENDED' })
    },
    [optimisticOrder, tasks, updateOrderMutation],
  )

  const activeTask = useMemo(() => tasks.find((t) => t.id === activeId), [tasks, activeId])
  const visibleOptimisticTask = getVisibleOptimisticTask(optimisticTask, tasks, searchQuery)
  const visibleTasks: TaskListItem[] = visibleOptimisticTask ? [visibleOptimisticTask, ...orderedTasks] : orderedTasks
  const taskCreationSettling = addTaskMutation.isPending || visibleOptimisticTask !== null

  // Check if we should show empty state
  const showEmptyState = !isLoading && !isPlaceholderData && visibleTasks.length === 0 && !searchQuery && !isAddingNew

  return {
    activeTask,
    cancelAddingTask,
    completingTasks,
    handleAddTask,
    handleCompleteTask,
    handleDeleteTask,
    handleDragEnd,
    handleDragStart,
    handleEditTask,
    handleSearch,
    isAddingNew,
    isLoading,
    orderedTasks,
    searchQuery,
    sensors,
    showEmptyState,
    startAddingTask,
    taskCreationSettling,
    totalCount,
    visibleOptimisticTask,
    visibleTasks,
  }
}

// Main Tasks Page Component
const TasksPage = () => {
  const { t } = useLingui()
  const {
    activeTask,
    cancelAddingTask,
    completingTasks,
    handleAddTask,
    handleCompleteTask,
    handleDeleteTask,
    handleDragEnd,
    handleDragStart,
    handleEditTask,
    handleSearch,
    isAddingNew,
    isLoading,
    orderedTasks,
    searchQuery,
    sensors,
    showEmptyState,
    startAddingTask,
    taskCreationSettling,
    totalCount,
    visibleOptimisticTask,
    visibleTasks,
  } = useTasksPageState()

  return (
    <div className="flex flex-col h-full overflow-hidden">
      {/* pt clears the floating header; scrolled rows pass beneath it. */}
      <div className="flex-1 overflow-y-auto pt-[var(--header-inset)]">
        <div
          className={cn(
            'mx-auto flex w-full max-w-[1200px] flex-col gap-3 px-4 py-4 md:px-12',
            pageCreateActionClearanceClass,
          )}
        >
          <PageSearch onSearch={handleSearch}>
            <PageHeader title={t`Tasks`}>
              {!showEmptyState && (
                <>
                  <PageSearch.Button label={t`Search tasks`} />
                  <PageCreateAction
                    label={t`New Task`}
                    onClick={startAddingTask}
                    disabled={isAddingNew || taskCreationSettling}
                  />
                </>
              )}
            </PageHeader>

            <PageSearch.Input placeholder={t`Search tasks…`} onSearch={handleSearch} />
          </PageSearch>

          {showEmptyState ? (
            <EmptyState
              icon={CheckCircle2}
              title={t`No tasks yet`}
              action={
                <Button variant="outline" onClick={startAddingTask} className="gap-2">
                  <Plus className="h-4 w-4" />
                  <Trans>Add Your First Task</Trans>
                </Button>
              }
            />
          ) : (
            <div className="space-y-2">
              {isLoading ? (
                <div className="space-y-2">
                  {[...Array(5)].map((_, i) => (
                    <div key={i} className="flex items-center gap-3 p-3">
                      <Skeleton className="h-5 w-5 rounded-md" />
                      <Skeleton className="h-5 flex-1" />
                      <Skeleton className="h-5 w-5 rounded-md" />
                    </div>
                  ))}
                </div>
              ) : (
                <DndContext
                  sensors={sensors}
                  collisionDetection={closestCenter}
                  modifiers={verticalAxisModifiers}
                  onDragStart={handleDragStart}
                  onDragEnd={handleDragEnd}
                >
                  <div className="space-y-2">
                    {isAddingNew && <NewTaskInput onAdd={handleAddTask} onCancel={cancelAddingTask} />}

                    {visibleOptimisticTask && (
                      <TaskItem
                        task={visibleOptimisticTask}
                        isPending
                        isCompleting={false}
                        onComplete={handleCompleteTask}
                        onEdit={handleEditTask}
                        onDelete={handleDeleteTask}
                      />
                    )}

                    <SortableContext items={orderedTasks.map((task) => task.id)} strategy={verticalListSortingStrategy}>
                      {orderedTasks.map((task) => (
                        <TaskItem
                          key={task.id}
                          task={task}
                          isCompleting={completingTasks.has(task.id)}
                          onComplete={handleCompleteTask}
                          onEdit={handleEditTask}
                          onDelete={handleDeleteTask}
                        />
                      ))}
                    </SortableContext>

                    {visibleTasks.length === 0 && searchQuery && (
                      <SettingsNoResults>
                        <Trans>No tasks found matching "{searchQuery}"</Trans>
                      </SettingsNoResults>
                    )}

                    {totalCount > 50 && (
                      <div className="text-center py-4 text-sm text-muted-foreground">
                        <Trans>Showing 50 of {totalCount} tasks</Trans>
                      </div>
                    )}
                  </div>

                  <DragOverlay dropAnimation={taskDropAnimation}>
                    {activeTask && (
                      <div className="flex items-center gap-3 rounded-lg bg-background px-3 py-2 shadow-lg border">
                        <GripVertical className="h-4 w-4 text-muted-foreground" />
                        <span className="flex-1 text-sm">{activeTask.item}</span>
                        <div
                          aria-hidden
                          className="size-[var(--icon-size-default)] rounded-md border border-border-strong"
                        />
                      </div>
                    )}
                  </DragOverlay>
                </DndContext>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}

export default TasksPage
